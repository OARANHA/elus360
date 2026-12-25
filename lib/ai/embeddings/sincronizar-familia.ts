/**
 * TROCA DE FAMÍLIA SELECIONADA PELO AMBIENTE → REINDEXAÇÃO COMPLETA.
 *
 * A família visível (OpenAI/Google) é trocada pela tela e o `PUT /provedor` já
 * enfileira todos os materiais. A família oculta `nvidia` é selecionada por
 * `ELUS_EMBEDDING_FAMILY` no ambiente da instalação, sem esse botão. Quando o
 * ambiente muda, as versões ativas continuam com o modelo antigo e a busca
 * filtra por modelo — sem reindexar, o acervo some em silêncio.
 *
 * Esta varredura (chamada pelo cron `kb-familia-da-instalacao`) encontra as
 * organizações com versão ativa de modelo diferente do selecionado e enfileira
 * todos os materiais delas pelo mesmo `enfileirarTodosOsMateriais` da troca de
 * provedor. O worker compara o modelo e refaz o índice; organizações paradas
 * não são tocadas. Sem o ambiente selecionado, sai antes de qualquer consulta.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { env } from "@/lib/env";
import {
  familiaSelecionadaNoAmbiente,
  modeloDeEmbedding,
  type FamiliaDeEmbedding,
} from "@/lib/ai/embeddings/chave";
import { enfileirarTodosOsMateriais } from "@/lib/ai/knowledge/reprepara-tudo";
import { logger } from "@/lib/logger";
import { idsDeOrgsParadas } from "@/lib/organizacao/operante";

const TAMANHO_DA_PAGINA = 500;
const LIMITE_DE_ORGANIZACOES_POR_RODADA = 50;

export interface ResultadoDaSincronizacaoDaFamilia {
  familia: FamiliaDeEmbedding | null;
  modelo: string | null;
  status: "sem_familia_da_instalacao" | "sem_chave" | "ok";
  organizacoes: number;
  restantes: number;
  emitidos: number;
  puladas: number;
  falhas: number;
}

export async function sincronizarReindexacaoDaFamiliaDaInstalacao(
  admin: SupabaseClient,
  requestId: string,
): Promise<ResultadoDaSincronizacaoDaFamilia> {
  const familia = familiaSelecionadaNoAmbiente();
  if (!familia) {
    return {
      familia: null,
      modelo: null,
      status: "sem_familia_da_instalacao",
      organizacoes: 0,
      restantes: 0,
      emitidos: 0,
      puladas: 0,
      falhas: 0,
    };
  }
  const modelo = modeloDeEmbedding(familia);
  const chaveNvidia =
    typeof env.NVIDIA_API_KEY === "string" ? env.NVIDIA_API_KEY.trim() : "";
  const chaveDeepInfra =
    typeof env.DEEPINFRA_API_KEY === "string" ? env.DEEPINFRA_API_KEY.trim() : "";
  if (familia === "nvidia" && !chaveNvidia) {
    return {
      familia,
      modelo,
      status: "sem_chave",
      organizacoes: 0,
      restantes: 0,
      emitidos: 0,
      puladas: 0,
      falhas: 0,
    };
  }
  if (familia === "deepinfra" && !chaveDeepInfra) {
    return {
      familia,
      modelo,
      status: "sem_chave",
      organizacoes: 0,
      restantes: 0,
      emitidos: 0,
      puladas: 0,
      falhas: 0,
    };
  }

  const organizacoesComModeloAntigo = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    let consulta = admin
      .from("ai_knowledge_versions")
      .select("id, organization_id, embedding_model")
      .eq("is_active", true)
      .order("id", { ascending: true })
      .limit(TAMANHO_DA_PAGINA);
    if (cursor) consulta = consulta.gt("id", cursor);
    const { data, error } = await consulta;
    if (error) throw new Error(`falha ao ler versões ativas: ${error.message}`);
    const linhas = (data ?? []) as Array<{
      id?: string;
      organization_id?: string;
      embedding_model?: unknown;
    }>;
    for (const linha of linhas) {
      if (typeof linha.organization_id === "string" && linha.embedding_model !== modelo) {
        organizacoesComModeloAntigo.add(linha.organization_id);
      }
    }
    if (linhas.length < TAMANHO_DA_PAGINA) break;
    const ultimo = linhas[linhas.length - 1]?.id;
    if (typeof ultimo !== "string" || !ultimo) break;
    cursor = ultimo;
  }

  if (organizacoesComModeloAntigo.size === 0) {
    return {
      familia,
      modelo,
      status: "ok",
      organizacoes: 0,
      restantes: 0,
      emitidos: 0,
      puladas: 0,
      falhas: 0,
    };
  }

  const paradas = new Set(await idsDeOrgsParadas(admin));
  const elegiveis = [...organizacoesComModeloAntigo]
    .filter((orgId) => !paradas.has(orgId))
    .sort();
  const processar = elegiveis.slice(0, LIMITE_DE_ORGANIZACOES_POR_RODADA);
  const restantes = Math.max(0, elegiveis.length - processar.length);

  let organizacoes = 0;
  let emitidos = 0;
  let puladas = 0;
  let falhas = 0;
  for (const orgId of processar) {
    const { data: pendente, error: erroPendente } = await admin
      .from("event_log")
      .select("id")
      .eq("organization_id", orgId)
      .eq("event_type", "knowledge_source.updated")
      .in("status", ["pending", "processing"])
      .limit(1)
      .maybeSingle();
    if (erroPendente) {
      throw new Error(`falha ao checar a fila da organização ${orgId}: ${erroPendente.message}`);
    }
    if (pendente) {
      puladas += 1;
      continue;
    }
    try {
      const fila = await enfileirarTodosOsMateriais({
        leitura: admin,
        admin,
        organizationId: orgId,
        requestId,
        motivo: "troca_de_provedor",
      });
      organizacoes += 1;
      emitidos += fila.emitidos;
    } catch (err) {
      falhas += 1;
      logger.warn("[kb-familia-da-instalacao] falha ao enfileirar organização", {
        organization_id: orgId,
        request_id: requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { familia, modelo, status: "ok", organizacoes, restantes, emitidos, puladas, falhas };
}
