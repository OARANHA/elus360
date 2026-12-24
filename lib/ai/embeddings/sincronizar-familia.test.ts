import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  env: { ELUS_EMBEDDING_FAMILY: "", NVIDIA_API_KEY: "" },
  versoes: [] as Array<Record<string, unknown>>,
  pendentes: [] as Array<Record<string, unknown>>,
  paradas: [] as string[],
  enfileirar: vi.fn(async (..._args: unknown[]) => ({
    total: 2,
    prioridade1: 0,
    prioridade2: 2,
    emitidos: 2,
  })),
  consultas: 0,
}));

vi.mock("@/lib/env", () => ({ env: h.env }));
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/ai/knowledge/reprepara-tudo", () => ({
  enfileirarTodosOsMateriais: h.enfileirar,
}));
vi.mock("@/lib/organizacao/operante", () => ({
  idsDeOrgsParadas: vi.fn(async () => h.paradas),
}));

import { FamiliaDaBaseIlegivelError } from "@/lib/ai/embeddings/chave";
import { sincronizarReindexacaoDaFamiliaDaInstalacao } from "@/lib/ai/embeddings/sincronizar-familia";

function adminFalso() {
  return {
    from: (tabela: string) => {
      h.consultas += 1;
      if (tabela === "ai_knowledge_versions") {
        const q = {
          select: () => q,
          eq: () => q,
          order: () => q,
          limit: async () => ({ data: h.versoes, error: null }),
          gt: async () => ({ data: h.versoes, error: null }),
        };
        return q;
      }
      if (tabela === "event_log") {
        const q = {
          select: () => q,
          eq: () => q,
          in: () => q,
          limit: () => q,
          maybeSingle: async () => ({ data: h.pendentes[0] ?? null, error: null }),
        };
        return q;
      }
      throw new Error(`tabela inesperada: ${tabela}`);
    },
  } as never;
}

beforeEach(() => {
  h.env.ELUS_EMBEDDING_FAMILY = "";
  h.env.NVIDIA_API_KEY = "";
  h.versoes = [];
  h.pendentes = [];
  h.paradas = [];
  h.enfileirar.mockClear();
  h.consultas = 0;
});

describe("reindexação quando a família do ambiente muda", () => {
  it("sem ELUS_EMBEDDING_FAMILY sai antes de qualquer consulta ao banco", async () => {
    const r = await sincronizarReindexacaoDaFamiliaDaInstalacao(adminFalso(), "req-1");

    expect(r.status).toBe("sem_familia_da_instalacao");
    expect(h.consultas).toBe(0);
    expect(h.enfileirar).not.toHaveBeenCalled();
  });

  it("nvidia sem chave da instalação não consulta nem enfileira (falha fechada)", async () => {
    h.env.ELUS_EMBEDDING_FAMILY = "nvidia";

    const r = await sincronizarReindexacaoDaFamiliaDaInstalacao(adminFalso(), "req-1");

    expect(r).toMatchObject({ status: "sem_chave", familia: "nvidia" });
    expect(h.consultas).toBe(0);
    expect(h.enfileirar).not.toHaveBeenCalled();
  });

  it("enfileira só organizações com versão ativa de modelo antigo e respeita org parada", async () => {
    h.env.ELUS_EMBEDDING_FAMILY = "nvidia";
    h.env.NVIDIA_API_KEY = "nvapi-ficticia";
    h.versoes = [
      { id: "v1", organization_id: "org-antiga", embedding_model: "openai/text-embedding-3-small" },
      { id: "v2", organization_id: "org-ja-nvidia", embedding_model: "nvidia/nemotron-3.5-embed-8b" },
      { id: "v3", organization_id: "org-parada", embedding_model: "google/gemini-embedding-001" },
    ];
    h.paradas = ["org-parada"];

    const r = await sincronizarReindexacaoDaFamiliaDaInstalacao(adminFalso(), "req-1");

    expect(r).toMatchObject({
      status: "ok",
      familia: "nvidia",
      modelo: "nvidia/nemotron-3.5-embed-8b",
      organizacoes: 1,
      emitidos: 2,
      restantes: 0,
    });
    expect(h.enfileirar).toHaveBeenCalledTimes(1);
    expect(h.enfileirar).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-antiga",
        motivo: "troca_de_provedor",
        requestId: "req-1",
      }),
    );
  });

  it("não duplica fila quando já há evento de conhecimento pendente para a organização", async () => {
    h.env.ELUS_EMBEDDING_FAMILY = "nvidia";
    h.env.NVIDIA_API_KEY = "nvapi-ficticia";
    h.versoes = [
      { id: "v1", organization_id: "org-1", embedding_model: "openai/text-embedding-3-small" },
    ];
    h.pendentes = [{ id: "ev-1" }];

    const r = await sincronizarReindexacaoDaFamiliaDaInstalacao(adminFalso(), "req-1");

    expect(r).toMatchObject({ status: "ok", organizacoes: 0, puladas: 1 });
    expect(h.enfileirar).not.toHaveBeenCalled();
  });

  it("valor desconhecido de família falha fechado", async () => {
    h.env.ELUS_EMBEDDING_FAMILY = "desconhecida";

    await expect(
      sincronizarReindexacaoDaFamiliaDaInstalacao(adminFalso(), "req-1"),
    ).rejects.toBeInstanceOf(FamiliaDaBaseIlegivelError);
    expect(h.consultas).toBe(0);
  });
});
