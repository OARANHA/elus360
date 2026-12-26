/**
 * A EDIÇÃO E A PUBLICAÇÃO QUE NÃO CONCLUÍRAM POR MOTIVO INTERNO REGISTRAM A CAUSA.
 *
 * `salvarRascunhoDaVersao`, `publicarVersao` e `reverterParaVersao` devolvem
 * `internal_error` sem mensagem quando a leitura ou a gravação não conclui fora
 * das recusas de regra. Quem recebe esse código procura a causa no log, pelo
 * `request_id` do pedido: ela tem de estar lá. E a leitura que não respondeu
 * não se confunde com "versão não encontrada", "assistente não encontrado",
 * "sem rascunho em aberto" nem "nenhuma versão até aqui".
 *
 *     pnpm vitest run lib/ai/agents/edicao.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const logSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logger", () => ({ logger: { error: logSpy, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
// ELUS: autoridade da edição (token ou sessão) e preflight técnico. A política
// de grants é testada em authorize-version-write.test.ts; aqui mede-se o fluxo
// de edição e que cada escrita passa pela RPC guardada.
vi.mock("@/lib/auth/server", () => ({
  loadAuthUser: vi.fn(async () => ({ id: "pessoa-1", support: false })),
}));
vi.mock("@/lib/auth/escritaDeAdminOuRecusa", () => ({
  escritaDeAdminOuRecusa: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/elus360/ai-managed/authorize-version-write", () => ({
  podeAlterarTecnicaDeVersao: vi.fn(async () => true),
}));
vi.mock("@/lib/elus360/ai-managed/server", () => ({
  podeGerenciarIaDaPlataforma: vi.fn(() => false),
}));

// O escopo (funis, materiais, provedor) não é o assunto daqui: sempre vale.
vi.mock("@/lib/ai/agents/escopo", () => ({
  validarEscopoDaVersao: vi.fn(async () => ({ ok: true })),
  codigoDoEscopo: () => "escopo_invalido",
  mensagemDoEscopo: () => "Escopo inválido.",
}));

// O aviso de rascunho salvo por aplicativo tem teste próprio
// (`tests/unit/aviso-de-rascunho-por-aplicativo.test.ts`); aqui se confere que
// salvar o chama com QUEM salvou.
const avisoSpy = vi.hoisted(() => vi.fn(async () => false));
vi.mock("@/lib/ai/agents/aviso-de-rascunho-por-aplicativo", () => ({ avisaRascunhoPorAplicativo: avisoSpy }));

const { publicarVersao, reverterParaVersao, salvarRascunhoDaVersao } = await import("./edicao");
const { impressaoDaVersao } = await import("./impressao-da-versao");
const { publishAgentVersion } = await import("./publish");

const ORG = "11111111-1111-4111-8111-111111111111";
const AGENTE = "a1a1a1a1-0000-4000-8000-000000000001";
const VERSAO = "b2b2b2b2-0000-4000-8000-000000000002";
const NOVA = "c3c3c3c3-0000-4000-8000-000000000003";
const DETALHE = "detalhe-sentinela do teste 6d0c, linha 12";

type Resposta = { data: unknown; error: unknown };
const semErro = (data: unknown): Resposta => ({ data, error: null });
const FALHOU: Resposta = { data: null, error: { message: DETALHE, code: "57014" } };

const LINHA_DO_AGENTE = {
  id: AGENTE,
  kind: "mcp_agent",
  archived_at: null,
  name: "Recepção",
  description: null,
  priority: 1,
  published_version_id: null,
};
const LINHA_DA_VERSAO = {
  id: VERSAO,
  agent_id: AGENTE,
  version_number: 1,
  status: "draft",
  system_prompt: "Você é a recepção da clínica. Atenda com educação.",
  provider: "anthropic",
  model: "claude-sonnet-5",
  credential_id: "d4d4d4d4-0000-4000-8000-000000000004",
  channel_session_id: "e5e5e5e5-0000-4000-8000-000000000005",
  tool_ids: [],
  trigger_config: null,
  max_steps: 10,
  token_budget: 50000,
  cost_budget_cents: 50,
  history_message_window: 20,
  history_token_window: 8000,
  handoff_keywords: [],
  handoff_tool_enabled: true,
  handoff_legal_enabled: false,
  image_vision_enabled: true,
  proposal_ai_draft_enabled: false,
  cases_enabled: false,
  operator_enabled: false,
  operator_model: null,
  operator_tool_ids: [],
  pipeline_ids: [],
  knowledge_source_ids: [],
  skill_names: null,
  split_messages: false,
  split_max_chars: 600,
  inbound_debounce_ms: null,
  reply_min_interval_ms: null,
  followup: { enabled: false, flow_pointer_ids: [] },
  voz_enabled: false,
  voz_quando: "espelhar",
};

/**
 * Banco programável para a edição guardada ELUS. Leituras de uma versão
 * (`leituraDaVersao`) seguem em ordem; a referência técnica e a reserva têm
 * respostas próprias; os RPCs guardados registram o payload em `criadas` (o que
 * de fato seria gravado) e simulam falha por `gravacao`/`criacao`.
 */
function banco(
  r: {
    agente?: Resposta;
    referencia?: Resposta;
    leituraDaVersao?: Resposta[];
    leituraDaPublicacao?: Resposta[];
    versoes?: unknown[];
    listaDeVersoes?: Resposta;
    gravacao?: Resposta;
    criacao?: Resposta;
    publicacao?: Resposta;
  } = {},
) {
  const leituras = [...(r.leituraDaVersao ?? [semErro(LINHA_DA_VERSAO)])];
  const leiturasPublicacao = r.leituraDaPublicacao ? [...r.leituraDaPublicacao] : null;
  const apagadas: string[] = [];
  const criadas: Array<Record<string, unknown>> = [];
  const consultas: Array<{ colunas: string; filtros: Record<string, unknown> }> = [];
  const from = (tabela: string) => {
    let apagando = false;
    const c: Record<string, unknown> = {};
    for (const metodo of ["order", "limit", "update"]) c[metodo] = () => c;
    const consulta = { colunas: "", filtros: {} as Record<string, unknown> };
    consultas.push(consulta);
    c.select = (colunas: string) => {
      consulta.colunas = colunas;
      return c;
    };
    c.eq = (coluna: string, valor: unknown) => {
      consulta.filtros[coluna] = valor;
      return c;
    };
    c.insert = (linha: Record<string, unknown>) => {
      if (tabela === "ai_agent_versions") criadas.push(linha);
      return c;
    };
    c.delete = () => {
      apagando = true;
      return c;
    };
    const lerSequencia = (seq: Resposta[]) =>
      seq.length > 1 ? seq.shift()! : seq[0]!;
    c.maybeSingle = async () => {
      if (tabela === "ai_agents") return r.agente ?? semErro(LINHA_DO_AGENTE);
      if (consulta.colunas === "provider, model, credential_id, operator_model") {
        return (
          r.referencia ??
          semErro({
            provider: LINHA_DA_VERSAO.provider,
            model: "claude-sonnet-4-6",
            credential_id: LINHA_DA_VERSAO.credential_id,
            operator_model: null,
          })
        );
      }
      if (consulta.colunas === "reserve_provider, reserve_model") {
        return lerSequencia(leituras);
      }
      if (consulta.colunas === "provider,credential_id,handoff_legal_enabled" && leiturasPublicacao) {
        return lerSequencia(leiturasPublicacao);
      }
      return lerSequencia(leituras);
    };
    c.single = async () => r.gravacao ?? semErro({ id: NOVA, version_number: 2 });
    // A cadeia aguardada direto: a lista de versões, ou o `delete`.
    c.then = (ok: (v: Resposta) => unknown) => {
      if (apagando) apagadas.push(tabela);
      return Promise.resolve(r.listaDeVersoes ?? semErro(r.versoes ?? [])).then(ok);
    };
    return c;
  };
  const rpc = async (nome: string, params: Record<string, unknown>) => {
    if (nome === "fn_elus_ai_draft_save_guarded") {
      const falha = r.gravacao;
      if (falha) return falha;
      if (params.p_mode === "create") {
        const resposta = r.criacao ?? semErro({ id: NOVA, version_number: 5, status: "draft" });
        if (resposta.error || !resposta.data || typeof resposta.data !== "object") return resposta;
        const row = resposta.data as Record<string, unknown>;
        if (typeof row.id === "string" && typeof row.version_number === "number") {
          criadas.push({
            ...(params.p_version_payload as Record<string, unknown>),
            version_number: row.version_number,
            status: "draft",
          });
        }
        return resposta;
      }
      return semErro({ id: VERSAO, version_number: 1, status: "draft" });
    }
    if (nome === "fn_elus_ai_version_create_guarded") {
      const falha = r.gravacao;
      if (falha) return falha;
      const resposta = r.criacao ?? semErro({ id: NOVA, version_number: 4, status: "draft" });
      if (resposta.error || !resposta.data || typeof resposta.data !== "object") return resposta;
      const row = resposta.data as Record<string, unknown>;
      if (typeof row.id === "string" && typeof row.version_number === "number") {
        criadas.push({
          ...(params.p_payload as Record<string, unknown>),
          version_number: row.version_number,
          status: "draft",
        });
      }
      return resposta;
    }
    if (nome === "fn_publish_ai_agent_version") {
      return (
        r.publicacao ??
        semErro({
          agent_id: AGENTE,
          version_id: NOVA,
          previous_version_id: null,
          published_at: "2026-01-01T00:00:00.000Z",
        })
      );
    }
    return semErro(null);
  };
  return { from, rpc, apagadas, criadas, consultas };
}
const ator = { userId: null, apiTokenId: "tok-1", requestId: "req-publicar" };
const pedido = { orgId: ORG, agentId: AGENTE, versionId: VERSAO, ator };

/** A causa está no log, na linha da edição, com o ponto onde parou e o `request_id` do pedido. */
function esperaACausaNoLog(onde: string) {
  expect(logSpy).toHaveBeenCalledWith(
    "[ai_agents/edicao] a edição não concluiu",
    expect.objectContaining({ onde, organization_id: ORG, agent_id: AGENTE, request_id: "req-publicar", error: DETALHE }),
  );
}

beforeEach(() => {
  logSpy.mockClear();
  avisoSpy.mockClear();
});

describe("publicarVersao — a publicação não concluiu", () => {
  it("motivo interno: sai `internal_error` sem a causa, e a causa fica no log com o request_id", async () => {
    const r = await publicarVersao(banco({ publicacao: { data: null, error: { message: DETALHE } } }) as never, pedido);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    expect(logSpy).toHaveBeenCalledWith(
      "[ai_agents/edicao] a publicação não concluiu",
      expect.objectContaining({ organization_id: ORG, agent_id: AGENTE, request_id: "req-publicar", error: DETALHE }),
    );
  });

  it("CONTROLE: recusa de regra segue com o código dela, sem linha de falha", async () => {
    const r = await publicarVersao(
      banco({ publicacao: { data: null, error: { message: "credential_not_validated" } } }) as never,
      pedido,
    );

    expect(r).toEqual({ ok: false, error: "credential_not_validated" });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("a leitura da versão não respondeu: sai `internal_error`, não `version_not_found`", async () => {
    const r = await publicarVersao(banco({ leituraDaVersao: [FALHOU] }) as never, pedido);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    esperaACausaNoLog("publicar.ler_versao");
  });

  it("a leitura da versão não respondeu já dentro da publicação: mesma resposta, e a causa fica no log", async () => {
    const r = await publicarVersao(banco({ leituraDaVersao: [semErro(LINHA_DA_VERSAO), FALHOU] }) as never, pedido);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    expect(logSpy).toHaveBeenCalledWith(
      "[ai_agents/publish] a leitura da versão não concluiu",
      expect.objectContaining({ request_id: "req-publicar", error: DETALHE }),
    );
  });

  it("CONTROLE: a versão que não existe segue `version_not_found`, sem linha de falha", async () => {
    const r = await publicarVersao(banco({ leituraDaVersao: [semErro(null)] }) as never, pedido);

    expect(r).toEqual({ ok: false, error: "version_not_found" });
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("publicarVersao — publica-se o que foi visto", () => {
  // O rascunho que a caixa de publicar mostrou, e a mesma linha regravada depois.
  const VISTA = { ...LINHA_DA_VERSAO, system_prompt: "Atenda com calma.", knowledge_source_ids: ["material-1"] };
  const REGRAVADA = { ...VISTA, knowledge_source_ids: ["material-1", "material-2"] };
  const publicacao = semErro({
    agent_id: AGENTE,
    version_id: VERSAO,
    previous_version_id: null,
    published_at: "2026-12-23T12:00:00.000Z",
  });
  const vista = impressaoDaVersao(VISTA as never);

  it("a linha de agora é a que a pessoa viu: publica", async () => {
    const db = banco({ leituraDaVersao: [semErro(VISTA)], publicacao });
    const funcaoDePublicar = vi.spyOn(db, "rpc");

    const r = await publicarVersao(db as never, { ...pedido, impressaoVista: vista });

    expect(r).toMatchObject({ ok: true, data: { version_id: VERSAO } });
    expect(funcaoDePublicar).toHaveBeenCalledOnce();
  });

  it("o rascunho foi regravado depois: recusa com `rascunho_mudou`, e nada é publicado", async () => {
    const db = banco({ leituraDaVersao: [semErro(REGRAVADA)], publicacao });
    const funcaoDePublicar = vi.spyOn(db, "rpc");

    const r = await publicarVersao(db as never, { ...pedido, impressaoVista: vista });

    expect(r).toEqual({ ok: false, error: "rascunho_mudou" });
    expect(funcaoDePublicar, "publicou o que ninguém viu").not.toHaveBeenCalled();
    // Recusa de regra, não falha: sem linha de erro no log.
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("CONTROLE: sem impressão (quem publica sem caixa, como o MCP do CRM), publica como sempre", async () => {
    const db = banco({ leituraDaVersao: [semErro(REGRAVADA)], publicacao });
    const funcaoDePublicar = vi.spyOn(db, "rpc");

    const r = await publicarVersao(db as never, pedido);

    expect(r).toMatchObject({ ok: true, data: { version_id: VERSAO } });
    expect(funcaoDePublicar).toHaveBeenCalledOnce();
  });

  it("a versão que não existe segue `version_not_found`, com ou sem impressão", async () => {
    const r = await publicarVersao(banco({ leituraDaVersao: [semErro(null)] }) as never, { ...pedido, impressaoVista: vista });

    expect(r).toEqual({ ok: false, error: "version_not_found" });
  });
});

describe("publishAgentVersion — a leitura da versão", () => {
  const publicar = { orgId: ORG, agentId: AGENTE, versionId: VERSAO, quemPublicou: { requestId: "req-publicar" } };

  it("não respondeu: sai `internal_error`, e a causa fica no log com o request_id de quem publica", async () => {
    const r = await publishAgentVersion(banco({ leituraDaVersao: [FALHOU] }) as never, publicar);

    expect(r).toEqual({ ok: false, code: "internal_error", message: "version_read_failed" });
    expect(logSpy).toHaveBeenCalledWith(
      "[ai_agents/publish] a leitura da versão não concluiu",
      expect.objectContaining({
        organization_id: ORG,
        agent_id: AGENTE,
        version_id: VERSAO,
        request_id: "req-publicar",
        error: DETALHE,
        code: "57014",
      }),
    );
  });

  it("CONTROLE: a versão que não existe segue `version_not_found`, sem linha de falha", async () => {
    const r = await publishAgentVersion(banco({ leituraDaVersao: [semErro(null)] }) as never, publicar);

    expect(r).toEqual({ ok: false, code: "version_not_found", message: "version_not_found" });
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("reverterParaVersao — a reserva de modelo vai junto", () => {
  it("a origem tem reserva: a cópia grava as duas colunas", async () => {
    const reserva = { reserve_provider: "openai", reserve_model: "gpt-5-mini" };
    const db = banco({ leituraDaVersao: [semErro({ ...LINHA_DA_VERSAO, ...reserva }), semErro({ version_number: 4 })] });
    await reverterParaVersao(db as never, pedido);

    expect(db.criadas).toEqual([expect.objectContaining(reserva)]);
  });

  it("a origem não tem reserva: as duas colunas ficam nulas", async () => {
    const semReserva = { reserve_provider: null, reserve_model: null };
    const db = banco({ leituraDaVersao: [semErro({ ...LINHA_DA_VERSAO, ...semReserva }), semErro({ version_number: 4 })] });
    await reverterParaVersao(db as never, pedido);

    expect(db.criadas).toEqual([expect.objectContaining(semReserva)]);
  });
});

describe("reverterParaVersao — a reversão não concluiu", () => {
  it("a leitura da versão não respondeu: sai `internal_error`, não `version_not_found`", async () => {
    const r = await reverterParaVersao(banco({ leituraDaVersao: [FALHOU] }) as never, pedido);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    esperaACausaNoLog("reverter.ler_versao");
  });

  it("a cópia da versão não foi gravada: sai `internal_error` sem a causa, e a causa fica no log", async () => {
    const r = await reverterParaVersao(banco({ gravacao: FALHOU }) as never, pedido);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    esperaACausaNoLog("reverter.criar");
  });

  it("a publicação da cópia não entrou: sai `internal_error`, a causa fica no log e a cópia é apagada", async () => {
    const db = banco({ publicacao: { data: null, error: { message: DETALHE } } });
    const r = await reverterParaVersao(db as never, pedido);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    expect(logSpy).toHaveBeenCalledWith(
      "[ai_agents/edicao] a publicação não concluiu",
      expect.objectContaining({ organization_id: ORG, agent_id: AGENTE, request_id: "req-publicar", error: DETALHE }),
    );
    expect(db.apagadas).toEqual(["ai_agent_versions"]);
  });

  it("CONTROLE: a versão que não existe segue `version_not_found`, sem linha de falha", async () => {
    const r = await reverterParaVersao(banco({ leituraDaVersao: [semErro(null)] }) as never, pedido);

    expect(r).toEqual({ ok: false, error: "version_not_found" });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("a leitura do assistente não respondeu: sai `internal_error`, não `not_found`, e a cópia não é criada", async () => {
    const db = banco({ agente: FALHOU });
    const r = await reverterParaVersao(db as never, pedido);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    esperaACausaNoLog("reverter.ler_agente");
    expect(db.criadas).toEqual([]);
  });

  it("CONTROLE: o assistente que não existe segue `not_found`, sem linha de falha", async () => {
    const r = await reverterParaVersao(banco({ agente: semErro(null) }) as never, pedido);

    expect(r).toEqual({ ok: false, error: "not_found" });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("sem referência técnica: falha fechado com `configuracao_ia_indisponivel`, e a cópia não é criada", async () => {
    const db = banco({ referencia: semErro(null) });
    const r = await reverterParaVersao(db as never, pedido);

    expect(r).toEqual({ ok: false, error: "configuracao_ia_indisponivel" });
    expect(db.criadas).toEqual([]);
  });

  it("CONTROLE: com as leituras respondendo, a cópia leva o número seguinte ao maior e é publicada", async () => {
    const db = banco({
      leituraDaVersao: [semErro({ ...LINHA_DA_VERSAO, version_number: 3 })],
      publicacao: semErro({
        agent_id: AGENTE,
        version_id: NOVA,
        previous_version_id: null,
        published_at: "2026-01-01T00:00:00.000Z",
      }),
    });
    const r = await reverterParaVersao(db as never, pedido);

    expect(r).toMatchObject({ ok: true, data: { new_version_id: NOVA } });
    expect(db.criadas).toEqual([expect.objectContaining({ version_number: 4, status: "draft" })]);
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("salvarRascunhoDaVersao — a gravação não concluiu", () => {
  const RASCUNHO = {
    system_prompt: "Você é a recepção da clínica. Atenda com educação e agende.",
    provider: "anthropic",
    model: "claude-sonnet-5",
    credential_id: "d4d4d4d4-0000-4000-8000-000000000004",
    tool_ids: [],
    channel_session_id: "e5e5e5e5-0000-4000-8000-000000000005",
    max_steps: 10,
    token_budget: 50000,
    cost_budget_cents: 50,
    history_message_window: 20,
    history_token_window: 8000,
    handoff_keywords: [],
    handoff_tool_enabled: true,
    cases_enabled: false,
    split_messages: false,
    split_max_chars: 600,
    followup: { enabled: false, flow_pointer_ids: [] },
    operator_enabled: false,
    operator_model: null,
    operator_tool_ids: [],
    pipeline_ids: [],
    knowledge_source_ids: [],
  };
  const salvar = { orgId: ORG, agentId: AGENTE, payload: RASCUNHO, ator };

  it("o rascunho em aberto não foi regravado: sai `internal_error` sem a causa, e a causa fica no log", async () => {
    const r = await salvarRascunhoDaVersao(
      banco({ versoes: [{ id: VERSAO, version_number: 1, status: "draft" }], gravacao: FALHOU }) as never,
      salvar,
    );

    expect(r).toEqual({ ok: false, error: "internal_error" });
    esperaACausaNoLog("salvar_rascunho.atualizar");
  });

  it("o rascunho novo não foi gravado: sai `internal_error` sem a causa, e a causa fica no log", async () => {
    const r = await salvarRascunhoDaVersao(banco({ gravacao: FALHOU }) as never, salvar);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    esperaACausaNoLog("salvar_rascunho.criar");
  });

  it("CONTROLE: com a gravação respondendo, o rascunho é salvo e não há linha de falha", async () => {
    const r = await salvarRascunhoDaVersao(banco() as never, salvar);

    expect(r).toMatchObject({ ok: true, data: { version_id: NOVA, criada: true } });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("rascunho CRIADO: o aviso é chamado com quem salvou — token (sem pessoa) ou a pessoa da tela", async () => {
    const db = banco();
    await salvarRascunhoDaVersao(db as never, salvar);
    await salvarRascunhoDaVersao(db as never, { ...salvar, ator: { ...ator, userId: "pessoa-1", apiTokenId: null } });

    expect(avisoSpy.mock.calls).toEqual([
      [db, { organizationId: ORG, agentId: AGENTE, userId: null }],
      [db, { organizationId: ORG, agentId: AGENTE, userId: "pessoa-1" }],
    ]);
  });

  it("rascunho REGRAVADO: o aviso é chamado do mesmo jeito", async () => {
    const db = banco({ versoes: [{ id: VERSAO, version_number: 1, status: "draft" }] });
    await salvarRascunhoDaVersao(db as never, salvar);

    expect(avisoSpy.mock.calls).toEqual([[db, { organizationId: ORG, agentId: AGENTE, userId: null }]]);
  });

  it("CONTROLE: o rascunho que não foi gravado não avisa", async () => {
    await salvarRascunhoDaVersao(banco({ gravacao: FALHOU }) as never, salvar);

    expect(avisoSpy).not.toHaveBeenCalled();
  });

  it("a leitura do assistente não respondeu: sai `internal_error`, não `not_found`, e nenhuma versão é criada", async () => {
    const db = banco({ agente: FALHOU });
    const r = await salvarRascunhoDaVersao(db as never, salvar);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    esperaACausaNoLog("salvar_rascunho.ler_agente");
    expect(db.criadas).toEqual([]);
  });

  it("CONTROLE: o assistente que não existe segue `not_found`, sem linha de falha", async () => {
    const r = await salvarRascunhoDaVersao(banco({ agente: semErro(null) }) as never, salvar);

    expect(r).toEqual({ ok: false, error: "not_found" });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("a lista de versões não respondeu: sai `internal_error`, e nenhuma versão é criada", async () => {
    const db = banco({ listaDeVersoes: FALHOU });
    const r = await salvarRascunhoDaVersao(db as never, salvar);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    esperaACausaNoLog("salvar_rascunho.ler_versoes");
    expect(db.criadas).toEqual([]);
  });

  it("CONTROLE: com rascunho em aberto na lista, é ele que é regravado, e nenhuma versão é criada", async () => {
    const db = banco({ versoes: [{ id: VERSAO, version_number: 1, status: "draft" }] });
    const r = await salvarRascunhoDaVersao(db as never, salvar);

    expect(r).toMatchObject({ ok: true, data: { version_id: VERSAO, criada: false } });
    expect(db.criadas).toEqual([]);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("a criação guardada respondeu sem id: sai `internal_error`, a causa fica no log e nada é gravado", async () => {
    const db = banco({ criacao: semErro({}) });
    const r = await salvarRascunhoDaVersao(db as never, salvar);

    expect(r).toEqual({ ok: false, error: "internal_error" });
    expect(logSpy).toHaveBeenCalledWith(
      "[ai_agents/edicao] a edição não concluiu",
      expect.objectContaining({
        onde: "salvar_rascunho.criar",
        organization_id: ORG,
        agent_id: AGENTE,
        request_id: "req-publicar",
        error: "resposta_invalida",
      }),
    );
    expect(db.criadas).toEqual([]);
  });

  it("CONTROLE: sem rascunho em aberto, a versão criada leva o número seguinte ao maior", async () => {
    const db = banco({ leituraDaVersao: [semErro({ version_number: 4 })] });
    const r = await salvarRascunhoDaVersao(db as never, salvar);

    expect(r).toMatchObject({ ok: true, data: { criada: true } });
    expect(db.criadas).toEqual([expect.objectContaining({ version_number: 5, status: "draft" })]);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("assistente sem versão nenhuma: ELUS falha fechado sem referência técnica e não grava", async () => {
    const db = banco({ leituraDaVersao: [semErro(null)], referencia: semErro(null) });
    const r = await salvarRascunhoDaVersao(db as never, salvar);

    expect(r).toEqual({ ok: false, error: "configuracao_ia_indisponivel" });
    expect(db.criadas).toEqual([]);
    expect(logSpy).not.toHaveBeenCalled();
  });

  describe("a reserva de modelo vai da versão publicada para o rascunho novo", () => {
    const COM_PUBLICADA = semErro({ ...LINHA_DO_AGENTE, published_version_id: VERSAO });
    const RESERVA = { reserve_provider: "openai", reserve_model: "gpt-5-mini" };
    const SEM_RESERVA = { reserve_provider: null, reserve_model: null };
    const NUMERO = semErro({ version_number: 4 });
    const LISTA = [{ id: VERSAO, version_number: 4, status: "published" }];
    const ANTIGA = "d4d4d4d4-0000-4000-8000-000000000004";
    const SEM_PUBLICADA = [
      { id: VERSAO, version_number: 2, status: "superseded" },
      { id: ANTIGA, version_number: 4, status: "superseded" },
    ];

    it("a publicada tem reserva: o rascunho novo grava as duas colunas", async () => {
      const db = banco({ agente: COM_PUBLICADA, versoes: LISTA, leituraDaVersao: [semErro(RESERVA), NUMERO] });
      const r = await salvarRascunhoDaVersao(db as never, salvar);

      expect(r).toMatchObject({ ok: true, data: { criada: true } });
      expect(db.criadas).toEqual([expect.objectContaining({ version_number: 5, ...RESERVA })]);
    });

    it("lê a reserva da versão publicada, presa à organização e ao assistente", async () => {
      const db = banco({ agente: COM_PUBLICADA, versoes: LISTA, leituraDaVersao: [semErro(RESERVA), NUMERO] });
      await salvarRascunhoDaVersao(db as never, salvar);

      expect(db.consultas).toContainEqual({
        colunas: "reserve_provider, reserve_model",
        filtros: { id: VERSAO, organization_id: ORG, agent_id: AGENTE },
      });
    });

    it("a publicada não tem reserva: as duas colunas ficam nulas", async () => {
      const db = banco({ agente: COM_PUBLICADA, versoes: LISTA, leituraDaVersao: [semErro(SEM_RESERVA), NUMERO] });
      await salvarRascunhoDaVersao(db as never, salvar);

      expect(db.criadas).toEqual([expect.objectContaining(SEM_RESERVA)]);
    });

    it("sem versão publicada: o rascunho novo herda a reserva da última versão", async () => {
      const db = banco({ versoes: SEM_PUBLICADA, leituraDaVersao: [semErro(RESERVA), NUMERO] });
      await salvarRascunhoDaVersao(db as never, salvar);

      expect(db.criadas).toEqual([expect.objectContaining(RESERVA)]);
      expect(db.consultas).toContainEqual({
        colunas: "reserve_provider, reserve_model",
        filtros: { id: ANTIGA, organization_id: ORG, agent_id: AGENTE },
      });
    });

    it("sem versão publicada e a leitura da última não respondeu: nada é gravado", async () => {
      const db = banco({ versoes: SEM_PUBLICADA, leituraDaVersao: [FALHOU, NUMERO] });
      const r = await salvarRascunhoDaVersao(db as never, salvar);

      expect(r).toEqual({ ok: false, error: "internal_error" });
      expect(db.criadas).toEqual([]);
      esperaACausaNoLog("salvar_rascunho.ler_reserva");
    });

    it("sem versão nenhuma: ELUS falha fechado sem referência técnica e nada é gravado", async () => {
      const db = banco({ leituraDaVersao: [NUMERO], referencia: semErro(null) });
      const r = await salvarRascunhoDaVersao(db as never, salvar);

      expect(r).toEqual({ ok: false, error: "configuracao_ia_indisponivel" });
      expect(db.criadas).toEqual([]);
    });

    it("a leitura da reserva não respondeu: sai `internal_error`, e nada é gravado", async () => {
      const db = banco({ agente: COM_PUBLICADA, versoes: LISTA, leituraDaVersao: [FALHOU, NUMERO] });
      const r = await salvarRascunhoDaVersao(db as never, salvar);

      expect(r).toEqual({ ok: false, error: "internal_error" });
      expect(db.criadas).toEqual([]);
      esperaACausaNoLog("salvar_rascunho.ler_reserva");
    });
  });
});
