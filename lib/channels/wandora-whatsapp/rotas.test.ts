import { beforeEach, describe, expect, it, vi } from "vitest";

import { isPublicPath } from "@/lib/auth/public-paths";
import { McpAuthError } from "@/lib/mcp/auth";

import { GET as lerSessao } from "@/app/api/v1/integrations/wandora/whatsapp/qr/session/route";
import { POST as iniciarSessao } from "@/app/api/v1/integrations/wandora/whatsapp/qr/session/route";
import { GET as lerQr } from "@/app/api/v1/integrations/wandora/whatsapp/qr/image/route";
import { POST as desconectar } from "@/app/api/v1/integrations/wandora/whatsapp/qr/disconnect/route";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const TOKEN_A = "33333333-3333-4333-8333-333333333333";
const TOKEN_B = "44444444-4444-4444-8444-444444444444";
const TOKEN_SEM_ESCOPO = "55555555-5555-4555-8555-555555555555";
const TOKEN_MODULO = "66666666-6666-4666-8666-666666666666";
const TOKEN_A_OUTRO = "88888888-8888-4888-8888-888888888888";
const CANAL_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CANAL_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USUARIO_DO_DONO = "77777777-7777-4777-8777-777777777777";
const NOME_A = "org_11111111";
const NOME_B = "org_22222222";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

type Linha = Record<string, unknown>;
type EntradaDeAuth = {
  organizationId: string;
  apiTokenId: string;
  scopes: string[];
  role: "agent";
  actor: { type: string; id: string; slug?: string };
};

const h = vi.hoisted(() => ({
  validate: vi.fn(),
  createAdmin: vi.fn(),
  audit: vi.fn(),
  getWaha: vi.fn(),
  proxy: vi.fn(),
  grupos: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@/lib/mcp/auth", async (original) => {
  const real = await original<typeof import("@/lib/mcp/auth")>();
  return { ...real, validateBearerToken: h.validate };
});
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: h.createAdmin }));
vi.mock("@/lib/audit", () => ({ audit: h.audit }));
vi.mock("@/lib/waha/client", async (original) => {
  const real = await original<typeof import("@/lib/waha/client")>();
  return { ...real, getWahaClient: h.getWaha };
});
vi.mock("@/lib/channels/proxy-de-saida", async (original) => {
  const real = await original<typeof import("@/lib/channels/proxy-de-saida")>();
  return { ...real, resolverProxyDaConexao: h.proxy };
});
vi.mock("@/lib/grupos/sincronizar-filtro", () => ({
  sincronizarRecebimentoDeGrupos: h.grupos,
}));
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

type Estado = {
  sessoes: Linha[];
  config: Linha[];
  auditorias: Linha[];
  falharConfig: boolean;
  erroInsert: { code?: string; message: string } | null;
  erroUpdate: { message: string } | null;
  auditFalha: boolean;
  waha: {
    createSession: ReturnType<typeof vi.fn>;
    startExistingSession: ReturnType<typeof vi.fn>;
    getVerifiedSession: ReturnType<typeof vi.fn>;
    logoutSession: ReturnType<typeof vi.fn>;
    deleteSession: ReturnType<typeof vi.fn>;
    definirRecebimentoDeGrupos: ReturnType<typeof vi.fn>;
  } | null;
};

let estado: Estado;
let proximoIdDaSessao: number;

function contem(valor: unknown, filtro: unknown): boolean {
  if (valor === filtro) return true;
  if (typeof valor !== "object" || valor === null || Array.isArray(valor)) return false;
  if (typeof filtro !== "object" || filtro === null || Array.isArray(filtro)) return false;
  return Object.entries(filtro as Record<string, unknown>).every(([chave, esperado]) =>
    contem((valor as Record<string, unknown>)[chave], esperado),
  );
}

function casaOr(linha: Linha, expressao: string): boolean {
  return expressao.split(",").some((parte) => {
    const achado = /^([a-zA-Z0-9_]+)(?:->>([a-zA-Z0-9_]+))?\.eq\.(.*)$/.exec(parte.trim());
    if (!achado) return false;
    const [, campo, subcampo, esperado] = achado;
    const bruto = subcampo
      ? ((linha[campo!] as Record<string, unknown> | null | undefined)?.[subcampo])
      : linha[campo!];
    return String(bruto) === esperado;
  });
}

function criarBanco() {
  const falha = () => estado.falharConfig;
  const tabelas: Record<string, Linha[]> = {
    get channel_sessions() {
      return estado.sessoes;
    },
    get platform_config() {
      return estado.config;
    },
    get api_audit_log() {
      return estado.auditorias;
    },
    channel_session_groups: [],
    channel_connection_requests: [],
  };

  return {
    from(tabela: string) {
      let operacao: "select" | "insert" | "update" = "select";
      let payload: Linha = {};
      const filtros: Array<(linha: Linha) => boolean> = [];
      let limite: number | undefined;
      let single = false;
      let selecionado = false;

      const casam = () => (tabelas[tabela] ?? []).filter((linha) => filtros.every((f) => f(linha)));

      const executar = async (): Promise<{ data: unknown; error: unknown; count?: number }> => {
        if (tabela === "platform_config" && falha()) {
          return { data: null, error: { message: "platform_config indisponível" } };
        }
        if (operacao === "insert") {
          if (estado.erroInsert) return { data: null, error: estado.erroInsert };
          const linhas = tabelas[tabela] ?? [];
          if (tabela === "channel_sessions") {
            const nome = payload.waha_session_name;
            if (linhas.some((linha) => linha.waha_session_name === nome)) {
              return { data: null, error: { code: "23505", message: "duplicate key" } };
            }
          }
          proximoIdDaSessao += 1;
          const nova: Linha = {
            id: `50000000-0000-4000-8000-00000000000${proximoIdDaSessao}`,
            archived_at: null,
            phone_number: null,
            ...payload,
          };
          linhas.push(nova);
          (tabelas[tabela] ??= linhas);
          return { data: single ? nova : selecionado ? [nova] : null, error: null };
        }
        if (operacao === "update") {
          if (estado.erroUpdate) return { data: null, error: estado.erroUpdate };
          const alvos = casam();
          for (const alvo of alvos) Object.assign(alvo, payload);
          return { data: selecionado ? alvos : null, error: null };
        }
        const resultado = casam();
        if (limite !== undefined) resultado.splice(limite);
        if (single) return { data: resultado[0] ?? null, error: null };
        return { data: resultado, error: null };
      };

      const builder: Record<string, unknown> = {
        select() {
          selecionado = true;
          return builder;
        },
        insert(valor: Linha) {
          operacao = "insert";
          payload = valor;
          selecionado = true;
          return builder;
        },
        update(valor: Linha) {
          operacao = "update";
          payload = valor;
          return builder;
        },
        eq(campo: string, valor: unknown) {
          filtros.push((linha) => linha[campo] === valor);
          return builder;
        },
        is(campo: string, valor: unknown) {
          filtros.push((linha) => (linha[campo] ?? null) === valor);
          return builder;
        },
        in(campo: string, valores: unknown[]) {
          filtros.push((linha) => valores.includes(linha[campo]));
          return builder;
        },
        or(expressao: string) {
          filtros.push((linha) => casaOr(linha, expressao));
          return builder;
        },
        contains(campo: string, valor: unknown) {
          filtros.push((linha) => contem(linha[campo], valor));
          return builder;
        },
        order() {
          return builder;
        },
        limit(n: number) {
          limite = n;
          return builder;
        },
        maybeSingle() {
          single = true;
          return builder;
        },
        single() {
          single = true;
          return builder;
        },
        then(resolver?: unknown, rejeitar?: unknown) {
          return executar().then(resolver as never, rejeitar as never);
        },
      };
      return builder;
    },
  };
}

function respostaDeFetch(
  status: number,
  bytes: Uint8Array = PNG,
  contentType = "image/png",
): Response {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (nome: string) => (nome.toLowerCase() === "content-type" ? contentType : null),
    },
    arrayBuffer: async () => buffer,
  } as unknown as Response;
}

function authPadrao(): Map<string, EntradaDeAuth> {
  return new Map([
    [
      "Bearer dsk_org_a",
      {
        organizationId: ORG_A,
        apiTokenId: TOKEN_A,
        scopes: ["integration:wandora", "mcp:read"],
        role: "agent",
        actor: { type: "api_token", id: TOKEN_A },
      },
    ],
    [
      "Bearer dsk_org_b",
      {
        organizationId: ORG_B,
        apiTokenId: TOKEN_B,
        scopes: ["integration:wandora", "mcp:read"],
        role: "agent",
        actor: { type: "api_token", id: TOKEN_B },
      },
    ],
    [
      "Bearer dsk_sem_escopo",
      {
        organizationId: ORG_A,
        apiTokenId: TOKEN_SEM_ESCOPO,
        scopes: ["mcp:read"],
        role: "agent",
        actor: { type: "api_token", id: TOKEN_SEM_ESCOPO },
      },
    ],
    [
      "Bearer dsk_modulo",
      {
        organizationId: ORG_A,
        apiTokenId: TOKEN_MODULO,
        scopes: ["integration:wandora"],
        role: "agent",
        actor: { type: "module", id: TOKEN_MODULO, slug: "wandora/onboarding" },
      },
    ],
    [
      "Bearer dsk_org_a_outro",
      {
        organizationId: ORG_A,
        apiTokenId: TOKEN_A_OUTRO,
        scopes: ["integration:wandora"],
        role: "agent",
        actor: { type: "api_token", id: TOKEN_A_OUTRO },
      },
    ],
  ]);
}

function requisicao(
  caminho: string,
  opcoes: { metodo?: string; token?: string | null; corpo?: unknown } = {},
): Request {
  const headers = new Headers();
  if (opcoes.token) headers.set("authorization", opcoes.token);
  return new Request(`http://localhost${caminho}`, {
    method: opcoes.metodo ?? "GET",
    headers,
    ...(opcoes.corpo !== undefined ? { body: JSON.stringify(opcoes.corpo) } : {}),
  });
}

const corpoDeInicio = (over: Linha = {}) => ({
  risk_acknowledged: true,
  risk_text_version: "qr-ban-risk-v1",
  risk_acknowledged_by: {
    provider: "wandora",
    user_id: USUARIO_DO_DONO,
    role: "owner",
  },
  ...over,
});

const pedirSessao = (token = "Bearer dsk_org_a", corpo: unknown = corpoDeInicio()) =>
  iniciarSessao(
    requisicao("/api/v1/integrations/wandora/whatsapp/qr/session", {
      metodo: "POST",
      token,
      corpo,
    }),
  );

const consultarSessao = (token: string | null = "Bearer dsk_org_a") =>
  lerSessao(
    requisicao("/api/v1/integrations/wandora/whatsapp/qr/session", { token }),
  );

const pedirImagem = (token = "Bearer dsk_org_a") =>
  lerQr(
    requisicao("/api/v1/integrations/wandora/whatsapp/qr/image", { token }),
  );

const pedirDesconexao = (token = "Bearer dsk_org_a") =>
  desconectar(
    requisicao("/api/v1/integrations/wandora/whatsapp/qr/disconnect", {
      metodo: "POST",
      token,
      corpo: {},
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  process.env.WAHA_API_BASE_URL = "https://transporte.invalido";
  process.env.WAHA_API_KEY = "chave-de-teste";
  proximoIdDaSessao = 0;
  estado = {
    sessoes: [],
    config: [],
    auditorias: [],
    falharConfig: false,
    erroInsert: null,
    erroUpdate: null,
    auditFalha: false,
    waha: {
      createSession: vi.fn(async (nome: string) => ({
        created: true,
        session: { name: nome, status: "STOPPED" },
      })),
      startExistingSession: vi.fn(async (nome: string) => ({
        name: nome,
        status: "SCAN_QR_CODE",
      })),
      getVerifiedSession: vi.fn(async (nome: string) => ({
        name: nome,
        status: "SCAN_QR_CODE",
      })),
      logoutSession: vi.fn(async () => undefined),
      deleteSession: vi.fn(async () => undefined),
      definirRecebimentoDeGrupos: vi.fn(async () => true),
    },
  };

  const auths = authPadrao();
  h.validate.mockImplementation(async (cabecalho: string | null) => {
    const entrada = cabecalho ? auths.get(cabecalho) : undefined;
    if (!entrada) throw new McpAuthError(-32001, 401, "Token inválido.");
    return entrada;
  });
  h.createAdmin.mockImplementation(() => criarBanco());
  h.audit.mockImplementation(async (entrada: Linha) => {
    if (estado.auditFalha) return;
    estado.auditorias.push({
      id: `aud-${estado.auditorias.length + 1}`,
      action: entrada.action,
      actor_user_id: entrada.actorUserId ?? null,
      actor_api_token_id: entrada.actorApiTokenId ?? null,
      organization_id: entrada.organizationId ?? null,
      resource_type: entrada.resourceType ?? null,
      resource_id: entrada.resourceId ?? null,
      metadata: entrada.metadata ?? {},
    });
  });
  h.getWaha.mockImplementation(() => estado.waha);
  h.proxy.mockResolvedValue(undefined);
  h.grupos.mockResolvedValue("sem_transporte");
  h.fetch.mockResolvedValue(respostaDeFetch(200));
  vi.stubGlobal("fetch", h.fetch);
});

describe("contrato de máquina do onboarding Wandora", () => {
  it("exige token de serviço com escopo próprio e não aceita sessão nem token de módulo", async () => {
    const semToken = await consultarSessao(null);
    expect(semToken.status).toBe(401);
    expect(h.getWaha).not.toHaveBeenCalled();

    const semEscopo = await consultarSessao("Bearer dsk_sem_escopo");
    expect(semEscopo.status).toBe(403);
    expect((await semEscopo.json()).error.code).toBe("forbidden_scope");

    const modulo = await consultarSessao("Bearer dsk_modulo");
    expect(modulo.status).toBe(403);
    expect((await modulo.json()).error.code).toBe("module_token_not_allowed_here");
    expect(h.getWaha).not.toHaveBeenCalled();
  });

  it("aceita somente os três caminhos exatos no proxy de borda", () => {
    expect(isPublicPath("/api/v1/integrations/wandora/whatsapp/qr/session")).toBe(true);
    expect(isPublicPath("/api/v1/integrations/wandora/whatsapp/qr/image")).toBe(true);
    expect(isPublicPath("/api/v1/integrations/wandora/whatsapp/qr/disconnect")).toBe(true);
    expect(isPublicPath("/api/v1/integrations/wandora/whatsapp/qr")).toBe(false);
    expect(isPublicPath("/api/v1/integrations/wandora/whatsapp/qr/session/extra")).toBe(false);
    expect(isPublicPath("/api/v1/integrations/wandora/whatsapp/qr/image/outro")).toBe(false);
  });

  it("recusa corpo sem aceite, versão errada ou identidade inválida antes de criar sessão ou chamar o transporte", async () => {
    for (const corpo of [
      {},
      { ...corpoDeInicio(), risk_acknowledged: false },
      { ...corpoDeInicio(), risk_text_version: "outra-versao" },
      {
        ...corpoDeInicio(),
        risk_acknowledged_by: { provider: "wandora", user_id: "nao-e-uuid", role: "owner" },
      },
      {
        ...corpoDeInicio(),
        risk_acknowledged_by: { provider: "wandora", user_id: USUARIO_DO_DONO, role: "member" },
      },
    ]) {
      const resposta = await pedirSessao("Bearer dsk_org_a", corpo);
      expect(resposta.status).toBe(422);
    }
    expect(estado.sessoes).toHaveLength(0);
    expect(estado.auditorias).toHaveLength(0);
    expect(estado.waha?.createSession).not.toHaveBeenCalled();
  });

  it("inicia a sessão só depois de gravar o aceite auditado e devolve o estado do transporte", async () => {
    const resposta = await pedirSessao();
    expect(resposta.status).toBe(200);
    const corpo = (await resposta.json()) as { data: { status: string; channel_session_id: string } };
    expect(corpo.data.status).toBe("SCAN_QR_CODE");
    expect(estado.sessoes).toHaveLength(1);
    const sessao = estado.sessoes[0]!;
    expect(corpo.data.channel_session_id).toBe(sessao.id);
    expect(sessao).toMatchObject({
      organization_id: ORG_A,
      provider: "waha",
      waha_session_name: NOME_A,
      metadata: { onboarding: true },
    });

    const aceite = estado.auditorias.find((linha) => linha.action === "channel.qr_risk_accepted");
    expect(aceite).toMatchObject({
      actor_user_id: null,
      actor_api_token_id: TOKEN_A,
      organization_id: ORG_A,
      resource_type: "channel_session",
      resource_id: sessao.id,
      metadata: {
        origem: "wandora_onboarding",
        risk_text_version: "qr-ban-risk-v1",
        channel_session_id: sessao.id,
        risk_acknowledged_by: {
          provider: "wandora",
          user_id: USUARIO_DO_DONO,
          role: "owner",
        },
      },
    });
    expect(typeof (aceite?.metadata as Record<string, unknown>).texto_hash).toBe("string");
    expect(estado.waha?.createSession).toHaveBeenCalledWith(NOME_A);
    expect(estado.waha?.startExistingSession).toHaveBeenCalledWith(NOME_A);
    expect(estado.auditorias.some((linha) => linha.action === "channel.connected" && linha.actor_api_token_id === TOKEN_A)).toBe(true);
  });

  it("não libera o QR antes do aceite persistido e não chama o transporte", async () => {
    estado.sessoes.push({
      id: CANAL_A,
      organization_id: ORG_A,
      provider: "waha",
      waha_session_name: NOME_A,
      status: "SCAN_QR_CODE",
      archived_at: null,
      metadata: { onboarding: true },
      phone_number: null,
    });

    const resposta = await pedirImagem();
    expect(resposta.status).toBe(409);
    expect((await resposta.json()).error.code).toBe("qr_risk_acceptance_required");
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("falha fechado quando o aceite não pôde ser persistido e não inicia o transporte", async () => {
    estado.auditFalha = true;
    const resposta = await pedirSessao();
    expect(resposta.status).toBe(500);
    expect((await resposta.json()).error.code).toBe("audit_failed");
    expect(estado.waha?.createSession).not.toHaveBeenCalled();
    expect(estado.waha?.startExistingSession).not.toHaveBeenCalled();

    estado.auditFalha = false;
    const qr = await pedirImagem();
    expect(qr.status).toBe(409);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("devolve o PNG somente depois do aceite da mesma organização e do mesmo token", async () => {
    await pedirSessao();
    expect(h.fetch).not.toHaveBeenCalled();

    const resposta = await pedirImagem();
    expect(resposta.status).toBe(200);
    expect(resposta.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await resposta.arrayBuffer())).toEqual(PNG);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    const url = String((h.fetch.mock.calls[0] as unknown[])[0]);
    expect(url).toBe("https://transporte.invalido/api/org_11111111/auth/qr?format=image");

    const outroToken = await pedirImagem("Bearer dsk_org_a_outro");
    expect(outroToken.status).toBe(409);
    expect((await outroToken.json()).error.code).toBe("qr_risk_acceptance_required");
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it("isola empresas: token B não enxerga nem desconecta a sessão da empresa A", async () => {
    estado.sessoes.push({
      id: CANAL_A,
      organization_id: ORG_A,
      provider: "waha",
      waha_session_name: NOME_A,
      status: "WORKING",
      archived_at: null,
      metadata: { onboarding: true },
      phone_number: "+5511999998888",
    });

    const statusB = await consultarSessao("Bearer dsk_org_b");
    expect(statusB.status).toBe(200);
    const corpoB = (await statusB.json()) as { data: { status: string; channel_session_id: string | null } };
    expect(corpoB.data).toEqual({ status: "NOT_STARTED", channel_session_id: null });

    const desconexaoB = await pedirDesconexao("Bearer dsk_org_b");
    expect(desconexaoB.status).toBe(200);
    expect(await desconexaoB.json()).toMatchObject({ data: { disconnected: true } });
    expect(estado.waha?.logoutSession).not.toHaveBeenCalled();
    expect(estado.waha?.deleteSession).not.toHaveBeenCalled();
    expect(estado.sessoes[0]).toMatchObject({ organization_id: ORG_A, status: "WORKING" });
  });

  it("consulta o status ao vivo e não professa conectado quando o transporte falha ou devolve estado desconhecido", async () => {
    estado.sessoes.push({
      id: CANAL_A,
      organization_id: ORG_A,
      provider: "waha",
      waha_session_name: NOME_A,
      status: "WORKING",
      archived_at: null,
      metadata: { onboarding: true },
      phone_number: null,
    });

    estado.waha!.getVerifiedSession.mockRejectedValueOnce(new Error("timeout"));
    const erro = await consultarSessao();
    expect(erro.status).toBe(502);
    expect((await erro.json()).error.code).toBe("provider_unavailable");

    estado.waha!.getVerifiedSession.mockResolvedValueOnce({ name: NOME_A, status: "PRETEND_CONNECTED" });
    const desconhecido = await consultarSessao();
    expect(desconhecido.status).toBe(502);
    expect((await desconhecido.json()).error.code).toBe("invalid_provider_response");
  });

  it("mapeia a ausência da sessão no transporte para STOPPED, nunca WORKING", async () => {
    estado.sessoes.push({
      id: CANAL_A,
      organization_id: ORG_A,
      provider: "waha",
      waha_session_name: NOME_A,
      status: "WORKING",
      archived_at: null,
      metadata: { onboarding: true },
      phone_number: null,
    });
    estado.waha!.getVerifiedSession.mockResolvedValueOnce(null);
    const resposta = await consultarSessao();
    expect(resposta.status).toBe(200);
    expect((await resposta.json()).data).toEqual({ status: "STOPPED", channel_session_id: CANAL_A });
    expect(estado.sessoes[0]!.status).toBe("STOPPED");
  });

  it("desconecta de verdade, grava STOPPED com auditoria do token e libera o número", async () => {
    estado.sessoes.push({
      id: CANAL_A,
      organization_id: ORG_A,
      provider: "waha",
      waha_session_name: NOME_A,
      status: "WORKING",
      archived_at: null,
      metadata: { onboarding: true },
      phone_number: "+5511999998888",
    });

    const resposta = await pedirDesconexao();
    expect(resposta.status).toBe(200);
    expect(await resposta.json()).toMatchObject({ data: { disconnected: true } });
    expect(estado.waha?.logoutSession).toHaveBeenCalledWith(NOME_A);
    expect(estado.waha?.deleteSession).toHaveBeenCalledWith(NOME_A);
    expect(estado.sessoes[0]).toMatchObject({
      status: "STOPPED",
      status_reason: "integration_disconnected",
      phone_number: null,
    });
    expect(estado.auditorias.some((linha) =>
      linha.action === "channel.wandora_qr_disconnected" &&
      linha.actor_api_token_id === TOKEN_A &&
      linha.organization_id === ORG_A &&
      linha.resource_id === CANAL_A,
    )).toBe(true);
  });

  it("não confirma desconexão quando o transporte falha e não marca a sessão como iniciada", async () => {
    estado.sessoes.push({
      id: CANAL_A,
      organization_id: ORG_A,
      provider: "waha",
      waha_session_name: NOME_A,
      status: "WORKING",
      archived_at: null,
      metadata: { onboarding: true },
      phone_number: "+5511999998888",
    });
    estado.waha!.logoutSession.mockRejectedValueOnce(new Error("waha_logout_500"));
    const resposta = await pedirDesconexao();
    expect(resposta.status).toBe(502);
    expect((await resposta.json()).error.code).toBe("provider_unavailable");
    expect(estado.waha?.deleteSession).not.toHaveBeenCalled();
    expect(estado.sessoes[0]).toMatchObject({
      status: "FAILED",
      status_reason: "connection_repair_required",
    });
  });

  it("falha no start não finge conexão e deixa a sessão em FAILED", async () => {
    estado.waha!.startExistingSession.mockRejectedValueOnce(new Error("waha_start_500"));
    const resposta = await pedirSessao();
    expect(resposta.status).toBe(502);
    expect((await resposta.json()).error.code).toBe("provider_unavailable");
    expect(estado.sessoes[0]).toMatchObject({
      status: "FAILED",
      status_reason: "connection_repair_required",
    });
  });

  it("traduz o limite do plano na criação da sessão sem tocar no transporte", async () => {
    estado.erroInsert = { code: "PT402", message: "limite_do_plano:canais:1" };
    const resposta = await pedirSessao();
    expect(resposta.status).toBe(409);
    const corpo = (await resposta.json()) as { error: { code: string; details: { recurso: string; limite: number } } };
    expect(corpo.error.code).toBe("plan_limit_reached");
    expect(corpo.error.details).toEqual({ recurso: "canais", limite: 1 });
    expect(estado.waha?.createSession).not.toHaveBeenCalled();
    expect(estado.auditorias).toHaveLength(0);
  });

  it("fecha QR e sessão quando a configuração do aviso de risco não pôde ser lida", async () => {
    estado.falharConfig = true;
    const sessao = await pedirSessao();
    expect(sessao.status).toBe(503);
    expect((await sessao.json()).error.code).toBe("qr_risk_unavailable");
    expect(estado.sessoes).toHaveLength(0);

    estado.sessoes.push({
      id: CANAL_A,
      organization_id: ORG_A,
      provider: "waha",
      waha_session_name: NOME_A,
      status: "SCAN_QR_CODE",
      archived_at: null,
      metadata: { onboarding: true },
      phone_number: null,
    });
    const qr = await pedirImagem();
    expect(qr.status).toBe(503);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("mapeia QR ainda não pronto e imagem inválida sem expor corpo do provedor", async () => {
    await pedirSessao();
    h.fetch.mockResolvedValueOnce(respostaDeFetch(409, new Uint8Array(), "application/json"));
    const naoPronto = await pedirImagem();
    expect(naoPronto.status).toBe(409);
    expect((await naoPronto.json()).error.code).toBe("qr_not_ready");

    h.fetch.mockResolvedValueOnce(respostaDeFetch(200, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), "image/png"));
    const invalida = await pedirImagem();
    expect(invalida.status).toBe(502);
    expect((await invalida.json()).error.code).toBe("invalid_provider_response");
  });
});
