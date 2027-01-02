import { randomUUID } from "node:crypto";

import { ok, fail } from "@/lib/api/wrappers";
import {
  autenticarTokenWandora,
  interpretarCorpoDeInicio,
  VERSAO_DO_RISCO_DO_QR_WANDORA,
} from "@/lib/elus360/wandora-whatsapp/contrato";
import { registrarAceiteDoRiscoDaIntegracao } from "@/lib/elus360/wandora-whatsapp/aceite";
import { respostaDeErroDaSessao } from "@/lib/elus360/wandora-whatsapp/resposta";
import {
  ativarSessaoDeOnboarding,
  clienteDeSessaoObrigatorio,
  consultarStatusDaSessao,
  garantirSessaoDeOnboarding,
  obterClienteDeSessao,
} from "@/lib/channels/wandora-whatsapp/sessao";
import { lerConfiguracaoDoAceiteDoRiscoNoQr } from "@/lib/instalacao/aceite-do-risco-no-qr-servidor";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const requestId = randomUUID();
  const auth = await autenticarTokenWandora(req, requestId);
  if (!auth.ok) return auth.response;

  try {
    const status = await consultarStatusDaSessao(
      createAdminClient(),
      obterClienteDeSessao(),
      auth.organizationId,
    );
    return ok(status, { requestId });
  } catch (error) {
    return respostaDeErroDaSessao(error, requestId);
  }
}

export async function POST(req: Request): Promise<Response> {
  const requestId = randomUUID();
  const auth = await autenticarTokenWandora(req, requestId);
  if (!auth.ok) return auth.response;

  const corpo = interpretarCorpoDeInicio(await req.json().catch(() => null));
  if (!corpo) {
    return fail("validation_failed", "Corpo inválido para iniciar a sessão.", 422, {
      requestId,
    });
  }

  try {
    const admin = createAdminClient();
    const configuracao = await lerConfiguracaoDoAceiteDoRiscoNoQr(admin);
    if (!configuracao.lida) {
      return fail(
        "qr_risk_unavailable",
        "Não foi possível conferir o aviso de risco desta instalação.",
        503,
        { requestId },
      );
    }

    const sessao = clienteDeSessaoObrigatorio();
    const linha = await garantirSessaoDeOnboarding(admin, auth.organizationId);
    if (linha.archived_at) {
      return fail(
        "channel_archived",
        "A sessão de onboarding desta organização está arquivada.",
        409,
        { requestId },
      );
    }

    const aceiteGravado = await registrarAceiteDoRiscoDaIntegracao(admin, {
      organizationId: auth.organizationId,
      apiTokenId: auth.apiTokenId,
      channelSessionId: linha.id,
      riskVersion: VERSAO_DO_RISCO_DO_QR_WANDORA,
      config: { texto: configuracao.texto, textoHash: configuracao.textoHash },
      acknowledgedBy: corpo.risk_acknowledged_by,
      requestId,
    });
    if (!aceiteGravado) {
      return fail(
        "audit_failed",
        "Não foi possível registrar o aceite do risco. A sessão não foi iniciada.",
        500,
        { requestId },
      );
    }

    const status = await ativarSessaoDeOnboarding(admin, sessao, linha, {
      organizationId: auth.organizationId,
      apiTokenId: auth.apiTokenId,
      requestId,
    });
    return ok(status, { requestId });
  } catch (error) {
    return respostaDeErroDaSessao(error, requestId);
  }
}
