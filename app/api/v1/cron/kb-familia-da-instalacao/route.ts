/**
 * GET/POST /api/v1/cron/kb-familia-da-instalacao
 *
 * Reindexação completa quando a família de embedding selecionada pelo ambiente
 * da instalação (`ELUS_EMBEDDING_FAMILY`, incluindo a família oculta `nvidia`)
 * difere do modelo das versões ativas. Sem família selecionada, sai antes de
 * qualquer consulta. Organizações paradas não são tocadas.
 *
 * Auth: Bearer `INTERNAL_CRON_SECRET` | `INTERNAL_SECRET` (fail-closed).
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { sincronizarReindexacaoDaFamiliaDaInstalacao } from "@/lib/ai/embeddings/sincronizar-familia";
import { autorizaCron } from "@/lib/auth/cron-auth";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

async function handler(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!autorizaCron(req)) {
    return fail("unauthorized", "cron secret ausente ou inválido", 401, { requestId });
  }
  try {
    const resultado = await sincronizarReindexacaoDaFamiliaDaInstalacao(
      createAdminClient(),
      requestId,
    );
    if (resultado.organizacoes > 0 || resultado.falhas > 0) {
      logger.info("[kb-familia-da-instalacao] rodada concluída", {
        ...resultado,
        request_id: requestId,
      });
    }
    return ok(resultado, { requestId });
  } catch (err) {
    const detalhe = err instanceof Error ? err.message : String(err);
    logger.error("[kb-familia-da-instalacao] falhou", { error: detalhe, request_id: requestId });
    return fail("cron_failed", detalhe, 500, { requestId });
  }
}

export const GET = handler;
export const POST = handler;
