import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";

import { fail, comIdDaRequisicao } from "@/lib/api/wrappers";
import {
  autenticarTokenWandora,
  VERSAO_DO_RISCO_DO_QR_WANDORA,
} from "@/lib/elus360/wandora-whatsapp/contrato";
import { aceiteDoRiscoDaIntegracaoRegistrado } from "@/lib/elus360/wandora-whatsapp/aceite";
import { respostaDeErroDaSessao } from "@/lib/elus360/wandora-whatsapp/resposta";
import {
  buscarSessaoDeOnboarding,
  obterImagemQr,
} from "@/lib/channels/wandora-whatsapp/sessao";
import { lerConfiguracaoDoAceiteDoRiscoNoQr } from "@/lib/instalacao/aceite-do-risco-no-qr-servidor";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const requestId = randomUUID();
  const auth = await autenticarTokenWandora(req, requestId);
  if (!auth.ok) return auth.response;

  try {
    const admin = createAdminClient();
    const linha = await buscarSessaoDeOnboarding(admin, auth.organizationId);
    if (!linha || linha.archived_at) {
      return fail("qr_not_ready", "O QR Code ainda não está pronto.", 409, { requestId });
    }

    const configuracao = await lerConfiguracaoDoAceiteDoRiscoNoQr(admin);
    if (!configuracao.lida) {
      return fail(
        "qr_risk_unavailable",
        "Não foi possível conferir o aviso de risco desta instalação.",
        503,
        { requestId },
      );
    }
    const aceitou = await aceiteDoRiscoDaIntegracaoRegistrado(admin, {
      organizationId: auth.organizationId,
      apiTokenId: auth.apiTokenId,
      channelSessionId: linha.id,
      riskVersion: VERSAO_DO_RISCO_DO_QR_WANDORA,
      textoHash: configuracao.textoHash,
    });
    if (!aceitou) {
      return fail(
        "qr_risk_acceptance_required",
        "É preciso aceitar o aviso de risco antes de mostrar o QR Code.",
        409,
        { requestId, headers: { "x-channel-state": "qr_risk_acceptance_required" } },
      );
    }

    const imagem = await obterImagemQr(linha);
    return comIdDaRequisicao(
      new NextResponse(imagem, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": "no-store, max-age=0",
        },
      }),
      requestId,
    );
  } catch (error) {
    return respostaDeErroDaSessao(error, requestId);
  }
}
