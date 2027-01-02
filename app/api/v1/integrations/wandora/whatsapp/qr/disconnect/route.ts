import { randomUUID } from "node:crypto";

import { ok } from "@/lib/api/wrappers";
import { autenticarTokenWandora } from "@/lib/elus360/wandora-whatsapp/contrato";
import { respostaDeErroDaSessao } from "@/lib/elus360/wandora-whatsapp/resposta";
import {
  desconectarSessaoDeOnboarding,
  obterClienteDeSessao,
} from "@/lib/channels/wandora-whatsapp/sessao";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const requestId = randomUUID();
  const auth = await autenticarTokenWandora(req, requestId);
  if (!auth.ok) return auth.response;

  try {
    const resultado = await desconectarSessaoDeOnboarding(
      createAdminClient(),
      obterClienteDeSessao(),
      {
        organizationId: auth.organizationId,
        apiTokenId: auth.apiTokenId,
        requestId,
      },
    );
    return ok(resultado, { requestId });
  } catch (error) {
    return respostaDeErroDaSessao(error, requestId);
  }
}
