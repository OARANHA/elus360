import type { SupabaseClient } from "@supabase/supabase-js";

import { audit } from "@/lib/audit";
import { traduzirLimiteDoPlano } from "@/lib/cobranca/limites";
import { getWahaClient, type OpcoesDeAcervo, type WahaClient } from "@/lib/waha/client";
import { logger } from "@/lib/logger";
import { lerGuardarHistorico } from "@/lib/channels/acervo-do-historico";
import {
  assertWahaConnectionIdle,
  ChannelConnectionError,
} from "@/lib/channels/connect-waha";
import { nomeCurtoDaSessao } from "@/lib/channels/nome-da-sessao";
import { ProxyRecusadoError, resolverProxyDaConexao } from "@/lib/channels/proxy-de-saida";
import { sincronizarRecebimentoDeGrupos } from "@/lib/grupos/sincronizar-filtro";

export type StatusSessaoWhatsapp =
  | "STARTING"
  | "SCAN_QR_CODE"
  | "WORKING"
  | "STOPPED"
  | "FAILED"
  | "NOT_STARTED";

const STATUS_REMOTOS = new Set<StatusSessaoWhatsapp>([
  "STARTING",
  "SCAN_QR_CODE",
  "WORKING",
  "STOPPED",
  "FAILED",
]);

const PNG_ASSINATURA = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const TETO_DO_QR_BYTES = 1_048_576;
const TETO_DO_QR_MS = 10_000;

export class SessaoWhatsappError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus: number,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "SessaoWhatsappError";
  }
}

export type LinhaSessaoWhatsapp = {
  id: string;
  organization_id: string;
  waha_session_name: string;
  status: string;
  archived_at: string | null;
  metadata: Record<string, unknown> | null;
  phone_number?: string | null;
};

type ClienteDeSessao = Pick<
  WahaClient,
  "createSession" | "startExistingSession" | "getVerifiedSession" | "logoutSession" | "deleteSession"
> &
  Partial<Pick<WahaClient, "definirRecebimentoDeGrupos">>;

export function obterClienteDeSessao(): WahaClient | null {
  return getWahaClient();
}

export function clienteDeSessaoObrigatorio(): WahaClient {
  const cliente = obterClienteDeSessao();
  if (!cliente) {
    throw new SessaoWhatsappError(
      "waha_not_configured",
      "O serviço de conexão não está configurado neste ambiente.",
      503,
    );
  }
  return cliente;
}

function validarStatusRemoto(status: string): StatusSessaoWhatsapp {
  if (STATUS_REMOTOS.has(status as StatusSessaoWhatsapp)) {
    return status as StatusSessaoWhatsapp;
  }
  throw new SessaoWhatsappError(
    "invalid_provider_response",
    "O serviço de conexão retornou um estado desconhecido.",
    502,
  );
}

export async function buscarSessaoDeOnboarding(
  db: SupabaseClient,
  organizationId: string,
): Promise<LinhaSessaoWhatsapp | null> {
  const { data, error } = await db
    .from("channel_sessions")
    .select("id, organization_id, waha_session_name, status, archived_at, metadata, phone_number")
    .eq("organization_id", organizationId)
    .eq("provider", "waha")
    .or(`metadata->>onboarding.eq.true,waha_session_name.eq.${nomeCurtoDaSessao(organizationId)}`)
    .order("created_at")
    .limit(1)
    .maybeSingle();
  if (error) {
    throw new SessaoWhatsappError(
      "store_unavailable",
      "Não foi possível consultar a sessão da organização.",
      503,
    );
  }
  return (data as LinhaSessaoWhatsapp | null) ?? null;
}

/**
 * Reaproveita a linha de onboarding da organização ou cria a primeira com o
 * mesmo contrato de banco do fluxo humano. Não toca em sessão de outra
 * organização: a consulta e o insert carregam sempre o organization_id do token.
 */
export async function garantirSessaoDeOnboarding(
  db: SupabaseClient,
  organizationId: string,
): Promise<LinhaSessaoWhatsapp> {
  const existente = await buscarSessaoDeOnboarding(db, organizationId);
  if (existente) return existente;

  const { data, error } = await db
    .from("channel_sessions")
    .insert({
      organization_id: organizationId,
      provider: "waha",
      waha_session_name: nomeCurtoDaSessao(organizationId),
      engine: "NOWEB",
      webhook_secret_encrypted: Buffer.from([0]),
      status: "STARTING",
      daily_message_limit: 250,
      metadata: {
        ai_gate: "allowlist",
        ai_gate_mode: "pre_go_live",
        ai_test_phone_numbers: [],
        onboarding: true,
      },
    })
    .select("id, organization_id, waha_session_name, status, archived_at, metadata, phone_number")
    .single();

  if (error) {
    if (error.code === "23505") {
      const concorrente = await buscarSessaoDeOnboarding(db, organizationId);
      if (concorrente) return concorrente;
    }
    const limite = traduzirLimiteDoPlano(error, "pt-BR");
    if (limite) {
      throw new SessaoWhatsappError(limite.code, limite.message, 409, limite.details);
    }
    throw new SessaoWhatsappError(
      "store_unavailable",
      "Não foi possível criar a sessão de onboarding.",
      503,
    );
  }
  if (!data) {
    throw new SessaoWhatsappError(
      "store_unavailable",
      "Não foi possível criar a sessão de onboarding.",
      503,
    );
  }
  return data as LinhaSessaoWhatsapp;
}

export async function consultarStatusDaSessao(
  db: SupabaseClient,
  waha: WahaClient | null,
  organizationId: string,
): Promise<{ status: StatusSessaoWhatsapp; channel_session_id: string | null }> {
  const linha = await buscarSessaoDeOnboarding(db, organizationId);
  if (!linha || linha.archived_at) {
    return { status: "NOT_STARTED", channel_session_id: null };
  }
  if (!waha) {
    throw new SessaoWhatsappError(
      "waha_not_configured",
      "O serviço de conexão não está configurado neste ambiente.",
      503,
    );
  }

  let remoto: Awaited<ReturnType<ClienteDeSessao["getVerifiedSession"]>>;
  try {
    remoto = await waha.getVerifiedSession(linha.waha_session_name);
  } catch {
    throw new SessaoWhatsappError(
      "provider_unavailable",
      "Não foi possível confirmar a conexão agora.",
      502,
    );
  }
  if (remoto && remoto.name !== linha.waha_session_name) {
    throw new SessaoWhatsappError(
      "invalid_provider_response",
      "A identidade da sessão não confere com a da organização.",
      502,
    );
  }
  const status: StatusSessaoWhatsapp = remoto === null
    ? "STOPPED"
    : validarStatusRemoto(remoto.status);
  const agora = new Date().toISOString();
  const { error } = await db
    .from("channel_sessions")
    .update({ status, last_health_check_at: agora })
    .eq("organization_id", organizationId)
    .eq("id", linha.id);
  if (error) {
    throw new SessaoWhatsappError(
      "store_unavailable",
      "Não foi possível registrar o status da conexão.",
      503,
    );
  }
  return { status, channel_session_id: linha.id };
}

export async function ativarSessaoDeOnboarding(
  db: SupabaseClient,
  waha: ClienteDeSessao,
  linha: LinhaSessaoWhatsapp,
  contexto: { organizationId: string; apiTokenId: string; requestId: string },
): Promise<{ status: StatusSessaoWhatsapp; channel_session_id: string }> {
  if (linha.archived_at) {
    throw new SessaoWhatsappError(
      "channel_archived",
      "A sessão de onboarding desta organização está arquivada.",
      409,
    );
  }

  try {
    await assertWahaConnectionIdle(db, contexto.organizationId, linha.id);
  } catch (error) {
    if (error instanceof ChannelConnectionError) {
      throw new SessaoWhatsappError(error.code, error.message, error.status);
    }
    throw new SessaoWhatsappError(
      "store_unavailable",
      "Não foi possível conferir se há outra conexão em andamento.",
      503,
    );
  }

  const opcoes: OpcoesDeAcervo = {};
  if (lerGuardarHistorico(linha.metadata)) opcoes.guardarHistorico = true;
  let proxy: Awaited<ReturnType<typeof resolverProxyDaConexao>>;
  try {
    proxy = await resolverProxyDaConexao(db, contexto.organizationId, linha.metadata);
  } catch (error) {
    if (error instanceof ProxyRecusadoError) {
      throw new SessaoWhatsappError("validation_failed", error.message, 422);
    }
    throw new SessaoWhatsappError(
      "store_unavailable",
      "Não foi possível resolver a saída da conexão.",
      503,
    );
  }
  if (proxy !== undefined) opcoes.proxy = proxy;

  try {
    if (Object.keys(opcoes).length > 0) {
      await waha.createSession(linha.waha_session_name, opcoes);
    } else {
      await waha.createSession(linha.waha_session_name);
    }
    const remoto = await waha.startExistingSession(linha.waha_session_name);
    if (remoto.name !== linha.waha_session_name) {
      throw new Error("connection_postcondition_mismatch");
    }
    const status = validarStatusRemoto(remoto.status);
    if (status === "STOPPED" || status === "FAILED") {
      throw new Error("connection_postcondition_failed");
    }
    const agora = new Date().toISOString();
    const { error } = await db
      .from("channel_sessions")
      .update({
        status,
        status_reason: null,
        last_status_change_at: agora,
        last_health_check_at: agora,
        consecutive_health_fails: 0,
      })
      .eq("organization_id", contexto.organizationId)
      .eq("id", linha.id);
    if (error) {
      throw new SessaoWhatsappError(
        "store_unavailable",
        "Não foi possível registrar o estado da conexão.",
        503,
      );
    }
    await sincronizarRecebimentoDeGrupos(
      db,
      typeof waha.definirRecebimentoDeGrupos === "function"
        ? (ref, receber) => waha.definirRecebimentoDeGrupos!(ref, receber)
        : undefined,
      {
        organizationId: contexto.organizationId,
        channelSessionId: linha.id,
        sessionRef: linha.waha_session_name,
      },
    );
    void audit({
      action: "channel.connected",
      actorUserId: null,
      actorApiTokenId: contexto.apiTokenId,
      organizationId: contexto.organizationId,
      resourceType: "channel_session",
      resourceId: linha.id,
      requestId: contexto.requestId,
      metadata: {
        origem: "wandora_onboarding",
        channel_session_id: linha.id,
      },
    });
    return { status, channel_session_id: linha.id };
  } catch (error) {
    if (error instanceof SessaoWhatsappError) throw error;
    logger.warn("wandora whatsapp: falha ao iniciar a sessão de onboarding", {
      request_id: contexto.requestId,
      organization_id: contexto.organizationId,
      channel_session_id: linha.id,
    });
    await db
      .from("channel_sessions")
      .update({
        status: "FAILED",
        status_reason: "connection_repair_required",
        last_status_change_at: new Date().toISOString(),
      })
      .eq("organization_id", contexto.organizationId)
      .eq("id", linha.id);
    throw new SessaoWhatsappError(
      "provider_unavailable",
      "Não foi possível iniciar a conexão com o WhatsApp.",
      502,
    );
  }
}

export async function obterImagemQr(
  linha: LinhaSessaoWhatsapp,
): Promise<ArrayBuffer> {
  if (linha.archived_at) {
    throw new SessaoWhatsappError("qr_not_ready", "O QR Code não está disponível.", 409);
  }
  const baseUrl = process.env.WAHA_API_BASE_URL;
  const apiKey = process.env.WAHA_API_KEY;
  if (!baseUrl || !apiKey || apiKey === "dev_plaintext_change_me") {
    throw new SessaoWhatsappError(
      "waha_not_configured",
      "O serviço de conexão não está configurado neste ambiente.",
      503,
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TETO_DO_QR_MS);
  let upstream: Response;
  try {
    upstream = await fetch(
      `${baseUrl}/api/${encodeURIComponent(linha.waha_session_name)}/auth/qr?format=image`,
      {
        headers: { "X-Api-Key": apiKey },
        cache: "no-store",
        signal: controller.signal,
      },
    );
  } catch (error) {
    if (controller.signal.aborted) {
      throw new SessaoWhatsappError(
        "provider_timeout",
        "O serviço de conexão não respondeu dentro do prazo.",
        504,
      );
    }
    throw new SessaoWhatsappError(
      "provider_unavailable",
      "Não foi possível consultar o QR Code agora.",
      502,
    );
  } finally {
    clearTimeout(timer);
  }

  if (upstream.status === 404 || upstream.status === 409) {
    throw new SessaoWhatsappError(
      "qr_not_ready",
      "O QR Code ainda não está pronto.",
      409,
    );
  }
  if (!upstream.ok) {
    throw new SessaoWhatsappError(
      "provider_unavailable",
      "Não foi possível consultar o QR Code agora.",
      502,
    );
  }
  const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("image/png")) {
    throw new SessaoWhatsappError(
      "invalid_provider_response",
      "O serviço de conexão não devolveu uma imagem PNG válida.",
      502,
    );
  }
  const corpo = await upstream.arrayBuffer();
  const bytes = new Uint8Array(corpo);
  if (
    bytes.byteLength > TETO_DO_QR_BYTES ||
    bytes.byteLength <= PNG_ASSINATURA.length ||
    !PNG_ASSINATURA.every((valor, indice) => bytes[indice] === valor)
  ) {
    throw new SessaoWhatsappError(
      "invalid_provider_response",
      "O serviço de conexão não devolveu uma imagem PNG válida.",
      502,
    );
  }
  return corpo;
}

export async function desconectarSessaoDeOnboarding(
  db: SupabaseClient,
  waha: WahaClient | null,
  contexto: { organizationId: string; apiTokenId: string; requestId: string },
): Promise<{ disconnected: true }> {
  const linha = await buscarSessaoDeOnboarding(db, contexto.organizationId);
  if (!linha || linha.archived_at) {
    return { disconnected: true };
  }
  if (!waha) {
    throw new SessaoWhatsappError(
      "waha_not_configured",
      "O serviço de conexão não está configurado neste ambiente.",
      503,
    );
  }

  try {
    await assertWahaConnectionIdle(db, contexto.organizationId, linha.id);
  } catch (error) {
    if (error instanceof ChannelConnectionError) {
      throw new SessaoWhatsappError(error.code, error.message, error.status);
    }
    throw new SessaoWhatsappError(
      "store_unavailable",
      "Não foi possível conferir se há outra conexão em andamento.",
      503,
    );
  }

  try {
    await waha.logoutSession(linha.waha_session_name);
    await waha.deleteSession(linha.waha_session_name);
  } catch {
    await db
      .from("channel_sessions")
      .update({
        status: "FAILED",
        status_reason: "connection_repair_required",
        last_status_change_at: new Date().toISOString(),
      })
      .eq("organization_id", contexto.organizationId)
      .eq("id", linha.id);
    throw new SessaoWhatsappError(
      "provider_unavailable",
      "Não foi possível desconectar a sessão com o WhatsApp.",
      502,
    );
  }

  const agora = new Date().toISOString();
  const { error } = await db
    .from("channel_sessions")
    .update({
      status: "STOPPED",
      status_reason: "integration_disconnected",
      phone_number: null,
      last_status_change_at: agora,
    })
    .eq("organization_id", contexto.organizationId)
    .eq("id", linha.id);
  if (error) {
    throw new SessaoWhatsappError(
      "store_unavailable",
      "O provedor confirmou a desconexão, mas o estado local não pôde ser gravado.",
      503,
    );
  }
  void audit({
    action: "channel.wandora_qr_disconnected",
    actorUserId: null,
    actorApiTokenId: contexto.apiTokenId,
    organizationId: contexto.organizationId,
    resourceType: "channel_session",
    resourceId: linha.id,
    requestId: contexto.requestId,
    metadata: {
      origem: "wandora_onboarding",
      channel_session_id: linha.id,
      provider_confirmed: true,
    },
  });
  return { disconnected: true };
}
