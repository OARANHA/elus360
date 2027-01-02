import type { SupabaseClient } from "@supabase/supabase-js";

import { audit } from "@/lib/audit";
import type { ConfiguracaoDoAceiteDoRiscoNoQr } from "@/lib/instalacao/aceite-do-risco-no-qr-servidor";

import type { IdentidadeQueAceitou } from "./contrato";

export const ORIGEM_DO_ACEITE_WANDORA = "wandora_onboarding";

export type DadosDoAceiteDaIntegracao = {
  organizationId: string;
  apiTokenId: string;
  channelSessionId: string;
  riskVersion: string;
  config: Pick<ConfiguracaoDoAceiteDoRiscoNoQr, "texto" | "textoHash">;
  acknowledgedBy: IdentidadeQueAceitou;
  requestId: string;
};

/**
 * Registra o aceite do risco de QR para a sessão da organização, atribuído ao
 * token de serviço e à pessoa do Wandora que confirmou. A escrita passa pelo
 * `api_audit_log` append-only; a leitura de volta é a prova que libera o QR.
 */
export async function registrarAceiteDoRiscoDaIntegracao(
  db: SupabaseClient,
  dados: DadosDoAceiteDaIntegracao,
): Promise<boolean> {
  await audit({
    action: "channel.qr_risk_accepted",
    actorUserId: null,
    actorApiTokenId: dados.apiTokenId,
    organizationId: dados.organizationId,
    resourceType: "channel_session",
    resourceId: dados.channelSessionId,
    requestId: dados.requestId,
    metadata: {
      origem: ORIGEM_DO_ACEITE_WANDORA,
      risk_text_version: dados.riskVersion,
      texto_aceito: dados.config.texto,
      texto_hash: dados.config.textoHash,
      channel_session_id: dados.channelSessionId,
      risk_acknowledged_by: {
        provider: dados.acknowledgedBy.provider,
        user_id: dados.acknowledgedBy.user_id,
        role: dados.acknowledgedBy.role,
      },
    },
  });

  return aceiteDoRiscoDaIntegracaoRegistrado(db, {
    organizationId: dados.organizationId,
    apiTokenId: dados.apiTokenId,
    channelSessionId: dados.channelSessionId,
    riskVersion: dados.riskVersion,
    textoHash: dados.config.textoHash,
  });
}

export async function aceiteDoRiscoDaIntegracaoRegistrado(
  db: SupabaseClient,
  parametros: {
    organizationId: string;
    apiTokenId: string;
    channelSessionId: string;
    riskVersion: string;
    textoHash: string;
  },
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from("api_audit_log")
      .select("id")
      .eq("action", "channel.qr_risk_accepted")
      .eq("organization_id", parametros.organizationId)
      .eq("actor_api_token_id", parametros.apiTokenId)
      .eq("resource_type", "channel_session")
      .eq("resource_id", parametros.channelSessionId)
      .contains("metadata", {
        origem: ORIGEM_DO_ACEITE_WANDORA,
        risk_text_version: parametros.riskVersion,
        texto_hash: parametros.textoHash,
      })
      .limit(1);
    if (error) return false;
    return Array.isArray(data) && data.length > 0;
  } catch {
    return false;
  }
}
