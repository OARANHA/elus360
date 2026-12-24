/**
 * EDITAR UM AGENTE DE IA — as três escritas que a tela do agente faz, num lugar
 * só: salvar rascunho, publicar e reverter para uma versão anterior.
 *
 * Moravam inline nas server actions de `app/app/ai/agents/[id]/_actions.ts`. O
 * MCP do CRM passou a oferecer as mesmas operações (dono corrigindo o prompt
 * pelo ChatGPT), e duas cópias da orquestração seriam duas réguas: a da tela e
 * a do MCP. Aqui fica a regra; a action e a ferramenta só traduzem quem chama.
 *
 * O que NÃO mudou ao extrair (é a mesma sequência, linha a linha):
 * ELUS360: rascunho/cadastro e criação de versão passam por RPCs protegidas,
 * sem bypass para tokens.
 *   - rascunho: `versionCreateSchema` → agente da organização e não arquivado →
 *     `validarEscopoDaVersao` → o rascunho VIGENTE pela régua da tela
 *     (`escolherVersoesDaTela`, com o ponteiro `published_version_id`) → PATCH
 *     nele com `versionPatchSchema`, ou criação sob lock → RPC protegida →
 *     auditoria `ai_agent.version_updated` / `ai_agent.version_created`;
 *   - publicar: ids de ferramenta aceitos pelo catálogo → `publishAgentVersion`
 *     (`fn_publish_ai_agent_version`, a única que troca o ponteiro) →
 *     `event_log` + `ai_agent.published`;
 *   - reverter: clona a versão de origem num rascunho novo e o publica; se a
 *     publicação recusa, o rascunho clonado é apagado → `ai_agent.reverted`.
 *
 * O que é novo: quem chama passa o ATOR (pessoa ou token). Pela tela é a
 * pessoa; pelo MCP é o token da conexão, e a auditoria grava
 * `actor_api_token_id` — a mesma forma da rota REST.
 *
 * ⚠️ A organização vem SEMPRE de quem chama (sessão ou token), nunca do pedido.
 * O client é service-role: o filtro por `organization_id` em cada consulta é o
 * que separa os tenants aqui.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { audit } from "@/lib/audit";
import { loadAuthUser } from "@/lib/auth/server";
import { escritaDeAdminOuRecusa } from "@/lib/auth/escritaDeAdminOuRecusa";
import { podeAlterarTecnicaDeVersao } from "@/lib/elus360/ai-managed/authorize-version-write";
import { podeGerenciarIaDaPlataforma } from "@/lib/elus360/ai-managed/server";
import { CODIGO_NOME_DE_AGENTE_EM_USO, ehNomeDeAgenteRepetido } from "@/lib/ai/agents/nome-repetido";
import { logger } from "@/lib/logger";
import { codigoDoEscopo, mensagemDoEscopo, validarEscopoDaVersao } from "@/lib/ai/agents/escopo";
import { publishAgentVersion, type PublishFail } from "@/lib/ai/agents/publish";
import { PUBLISH_ERROR_CODES, agentMcpPatchSchema, versionCreateSchema, versionPatchSchema } from "@/lib/ai/agents/validation";
import { escolherVersoesDaTela } from "@/lib/ai/agents/versoes-da-tela";
import { toolIdAceito } from "@/lib/mcp/servidor-externo/ids";
// Do catálogo estático, e não de `@/lib/mcp/tools`: as ferramentas do MCP que
// editam agentes importam ESTE módulo, e o índice delas importaria a si mesmo.
import { VALID_TOOL_IDS } from "@/lib/mcp/tools/catalog";
import { VERSION_COLUMNS, linhaDoRascunhoClonado, type LinhaDaVersao } from "./linha-da-versao";

export { VERSION_COLUMNS, linhaDoRascunhoClonado, type LinhaDaVersao } from "./linha-da-versao";

/** Quem edita. Pela tela, a pessoa; pelo MCP, o token (e `userId` nulo). */
export interface AtorDaEdicao {
  userId: string | null;
  apiTokenId: string | null;
  requestId: string;
}

export type ResultadoDaEdicao<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; message?: string; details?: unknown };

export interface AgenteDaEdicao {
  id: string;
  kind: string;
  archived_at: string | null;
  name: string | null;
  description: string | null;
  priority: number | null;
  published_version_id: string | null;
}

// Ator derivado pelo chamador autenticado, nunca pelo payload. O token MCP
// não consulta cookies nem recebe bypass de platform admin.
async function autoridadeDaEdicao(ator: AtorDaEdicao): Promise<
  { ok: true; via: "session" | "token"; platformBypass: boolean } |
  { ok: false; error: string }
> {
  if (ator.userId === null && typeof ator.apiTokenId === "string" && ator.apiTokenId.length > 0) {
    return { ok: true, via: "token", platformBypass: false };
  }
  if (ator.apiTokenId !== null || typeof ator.userId !== "string" || !ator.userId) {
    return { ok: false, error: "unauthenticated" };
  }
  const user = await loadAuthUser();
  if (!user || user.id !== ator.userId) return { ok: false, error: "unauthenticated" };
  if (!podeGerenciarIaDaPlataforma(user)) return { ok: true, via: "session", platformBypass: false };
  const permitido = await escritaDeAdminOuRecusa();
  if (!permitido.ok) return permitido;
  return { ok: true, via: "session", platformBypass: true };
}

async function referenciaTecnica(admin: SupabaseClient, orgId: string, agentId: string) {
  const { data, error } = await admin.from("ai_agent_versions")
    .select("provider, model, credential_id, operator_model")
    .eq("organization_id", orgId).eq("agent_id", agentId)
    .order("version_number", { ascending: false }).limit(1).maybeSingle();
  return error ? null : data;
}

function erroDaEscrita(data: unknown, error: unknown): string | null {
  if (ehNomeDeAgenteRepetido(error)) return CODIGO_NOME_DE_AGENTE_EM_USO;
  if (error || !data || typeof data !== "object" || Array.isArray(data)) return "internal_error";
  if ("error" in data) return data.error === "forbidden_platform_ai" ? "forbidden_platform_ai" : "version_conflict";
  return null;
}

async function lerAgente(admin: SupabaseClient, orgId: string, agentId: string): Promise<AgenteDaEdicao | null> {
  const { data } = await admin
    .from("ai_agents")
    .select("id, kind, archived_at, name, description, priority, published_version_id")
    .eq("id", agentId)
    .eq("organization_id", orgId)
    .maybeSingle();
  return (data as AgenteDaEdicao | null) ?? null;
}

// ---------------------------------------------------------------------------
// Salvar rascunho
// ---------------------------------------------------------------------------

export async function salvarRascunhoDaVersao(
  admin: SupabaseClient,
  args: { orgId: string; agentId: string; payload: unknown; ator: AtorDaEdicao; cadastro?: unknown },
): Promise<ResultadoDaEdicao<{ version_id: string; version_number: number; criada: boolean; agente: AgenteDaEdicao }>> {
  const { orgId, agentId, payload, ator } = args;

  const parsed = versionCreateSchema.safeParse(payload);
  if (!parsed.success) {
    return { ok: false, error: "validation_failed", details: parsed.error.flatten() };
  }
  const v = parsed.data;
  const cadastro = args.cadastro === undefined ? null : agentMcpPatchSchema.safeParse(args.cadastro);
  if (cadastro && !cadastro.success) return { ok: false, error: "validation_failed", details: cadastro.error.flatten() };
  const autoridade = await autoridadeDaEdicao(ator);
  if (!autoridade.ok) return autoridade;
  const agente = await lerAgente(admin, orgId, agentId);
  if (!agente) return { ok: false, error: "not_found" };
  if (agente.archived_at) return { ok: false, error: "agent_archived" };
  const cadastroPatch: Record<string, unknown> = {};
  if (cadastro?.success) {
    for (const campo of ["name", "description", "priority"] as const) {
      const novo = cadastro.data[campo];
      if (novo !== undefined && (agente[campo] ?? null) !== (novo ?? null)) cadastroPatch[campo] = novo ?? null;
    }
  }

  // O escopo aponta para coisas que EXISTEM nesta organização.
  const escopo = await validarEscopoDaVersao(admin, orgId, {
    provider: v.provider,
    pipeline_ids: v.pipeline_ids,
    knowledge_source_ids: v.knowledge_source_ids,
    skill_names: v.skill_names,
    credential_id: v.credential_id,
    channel_session_id: v.channel_session_id,
  });
  if (!escopo.ok) {
    return { ok: false, error: codigoDoEscopo(escopo), message: mensagemDoEscopo(escopo) };
  }

  // Em QUAL rascunho esta escrita cai — pela MESMA régua que a tela usa para
  // decidir qual versão abrir. Ver o histórico do defeito em `_actions.ts`
  // (rascunho SUPERADO não é regravado; o ponteiro é medida, não palpite).
  const { data: versoes, error: erroVersoes } = await admin
    .from("ai_agent_versions")
    .select("id, version_number, status")
    .eq("organization_id", orgId)
    .eq("agent_id", agentId)
    .order("version_number", { ascending: false });
  if (erroVersoes) return { ok: false, error: "version_conflict" };
  const { draft: rascunhoVigente } = escolherVersoesDaTela(versoes ?? [], agente.published_version_id ?? null);

  let versionId: string;
  let versionNumber: number;
  let criada: boolean;
  let fields: string[];
  if (rascunhoVigente) {
    const patch = versionPatchSchema.safeParse(payload);
    if (!patch.success) return { ok: false, error: "validation_failed", details: patch.error.flatten() };
    const { data: previous, error: readError } = await admin.from("ai_agent_versions")
      .select("id, status, provider, model, credential_id, operator_model, system_prompt, followup")
      .eq("id", rascunhoVigente.id).eq("agent_id", agentId).eq("organization_id", orgId).maybeSingle();
    if (readError || !previous) return { ok: false, error: "version_conflict" };
    if (previous.status !== "draft") return { ok: false, error: "version_immutable" };
    if (!(await podeAlterarTecnicaDeVersao({
      via: autoridade.via, authUserId: ator.userId, organizationId: orgId,
      anteriorDoServidor: previous, propostaValidada: patch.data,
    }))) return { ok: false, error: "forbidden_platform_ai" };
    const { data, error } = await admin.rpc("fn_elus_ai_draft_save_guarded", {
      p_org: orgId, p_agent: agentId, p_version: rascunhoVigente.id, p_mode: "patch",
      p_version_payload: patch.data, p_agent_patch: cadastroPatch,
      p_expected: {
        provider: previous.provider, model: previous.model, credential_id: previous.credential_id,
        operator_model: previous.operator_model,
        ...(patch.data.system_prompt !== undefined ? { system_prompt: previous.system_prompt } : {}),
        ...(patch.data.followup !== undefined ? { followup: previous.followup } : {}),
      },
      p_platform_bypass: autoridade.platformBypass,
    });
    const erro = erroDaEscrita(data, error);
    if (erro) return { ok: false, error: erro };
    versionId = rascunhoVigente.id;
    versionNumber = rascunhoVigente.version_number;
    criada = false;
    fields = Object.keys(patch.data);
  } else {
    const reference = await referenciaTecnica(admin, orgId, agentId);
    if (!reference) return { ok: false, error: "configuracao_ia_indisponivel" };
    if (!(await podeAlterarTecnicaDeVersao({
      via: autoridade.via, authUserId: ator.userId, organizationId: orgId,
      anteriorDoServidor: reference, propostaValidada: v,
    }))) return { ok: false, error: "forbidden_platform_ai" };
    const { data, error } = await admin.rpc("fn_elus_ai_draft_save_guarded", {
      p_org: orgId, p_agent: agentId, p_version: null, p_mode: "create",
      p_version_payload: { ...v, created_by: ator.userId }, p_agent_patch: cadastroPatch,
      p_expected: {}, p_platform_bypass: autoridade.platformBypass,
    });
    const erro = erroDaEscrita(data, error);
    if (erro) return { ok: false, error: erro };
    if (typeof data.id !== "string" || typeof data.version_number !== "number") return { ok: false, error: "internal_error" };
    versionId = data.id;
    versionNumber = data.version_number;
    criada = true;
    fields = Object.keys(v);
  }
  void audit({
    action: criada ? "ai_agent.version_created" : "ai_agent.version_updated",
    actorUserId: ator.userId, actorApiTokenId: ator.apiTokenId,
    organizationId: orgId, resourceType: "ai_agent_version", resourceId: versionId,
    requestId: ator.requestId,
    metadata: criada ? { agent_id: agentId, version_number: versionNumber } : { agent_id: agentId, fields },
  });
  if (Object.keys(cadastroPatch).length) {
    void audit({
      action: "ai_agent.updated", actorUserId: ator.userId, actorApiTokenId: ator.apiTokenId,
      organizationId: orgId, resourceType: "ai_agent", resourceId: agentId,
      requestId: ator.requestId, metadata: { fields: Object.keys(cadastroPatch) },
    });
  }
  return { ok: true, data: { version_id: versionId, version_number: versionNumber, criada, agente } };
}

// ---------------------------------------------------------------------------
// Publicar
// ---------------------------------------------------------------------------

function registrarPublicacao(
  admin: SupabaseClient,
  orgId: string,
  r: { agent_id: string; version_id: string; previous_version_id: string | null; published_at: string },
): void {
  void admin
    .from("event_log")
    .insert({
      organization_id: orgId,
      event_type: "ai_agent.published",
      // `entity_kind` é NOT NULL sem default: sem ele o evento nunca é gravado.
      entity_kind: "ai_agent",
      payload: {
        agent_id: r.agent_id,
        version_id: r.version_id,
        previous_version_id: r.previous_version_id,
        published_at: r.published_at,
      },
    })
    .then(({ error }) => {
      if (error) logger.error("[ai_agents/edicao] event_log error", { error: error.message });
    });
}

function ferramentasInvalidas(toolIds: string[] | null | undefined): string[] {
  const validos = new Set<string>(VALID_TOOL_IDS as readonly string[]);
  return (toolIds ?? []).filter((t) => !toolIdAceito(t, validos));
}

/**
 * A publicação que não entrou. Recusa de regra segue com o código dela. O que
 * não é recusa sai como `internal_error`, e a causa fica no log, com o
 * `request_id` do pedido.
 */
function publicacaoQueNaoEntrou(
  r: PublishFail,
  args: { orgId: string; agentId: string; ator: AtorDaEdicao },
): { ok: false; error: string } {
  if (PUBLISH_ERROR_CODES.has(r.code)) return { ok: false, error: r.code };
  logger.error("[ai_agents/edicao] a publicação não concluiu", {
    organization_id: args.orgId,
    agent_id: args.agentId,
    request_id: args.ator.requestId,
    error: r.message.slice(0, 500),
  });
  return { ok: false, error: "internal_error" };
}

export async function publicarVersao(
  admin: SupabaseClient,
  args: { orgId: string; agentId: string; versionId: string; ator: AtorDaEdicao },
): Promise<ResultadoDaEdicao<{ version_id: string; previous_version_id: string | null; published_at: string }>> {
  const { orgId, agentId, versionId, ator } = args;
  const autoridade = await autoridadeDaEdicao(ator);
  if (!autoridade.ok) return autoridade;

  const { data: alvo } = await admin
    .from("ai_agent_versions")
    .select("id, agent_id, tool_ids")
    .eq("id", versionId)
    .eq("organization_id", orgId)
    .maybeSingle();
  if (!alvo || (alvo as { agent_id: string }).agent_id !== agentId) {
    return { ok: false, error: "version_not_found" };
  }
  const invalidas = ferramentasInvalidas((alvo as { tool_ids: string[] | null }).tool_ids);
  if (invalidas.length > 0) {
    return { ok: false, error: "tool_id_invalid", details: { invalid: invalidas } };
  }

  const r = await publishAgentVersion(admin, {
    orgId,
    agentId,
    versionId,
    quemPublicou: { actorUserId: ator.userId, actorApiTokenId: ator.apiTokenId, requestId: ator.requestId },
  });
  if (!r.ok) {
    return publicacaoQueNaoEntrou(r, args);
  }

  registrarPublicacao(admin, orgId, r);
  void audit({
    action: "ai_agent.published",
    actorUserId: ator.userId,
    actorApiTokenId: ator.apiTokenId,
    organizationId: orgId,
    resourceType: "ai_agent",
    resourceId: agentId,
    requestId: ator.requestId,
    metadata: { version_id: r.version_id, previous_version_id: r.previous_version_id },
  });

  return {
    ok: true,
    data: { version_id: r.version_id, previous_version_id: r.previous_version_id, published_at: r.published_at },
  };
}

// ---------------------------------------------------------------------------
// Reverter
// ---------------------------------------------------------------------------

/**
 * Cria uma nova versão idêntica a `versionId` e a publica. Mesma validação de
 * ferramentas e de escopo do publicar. Se a publicação recusa, o rascunho
 * clonado é apagado — reverter não deixa lixo no Histórico.
 */
export async function reverterParaVersao(
  admin: SupabaseClient,
  args: { orgId: string; agentId: string; versionId: string; ator: AtorDaEdicao },
): Promise<
  ResultadoDaEdicao<{ new_version_id: string; new_version_number: number; previous_version_id: string | null }>
> {
  const { orgId, agentId, versionId, ator } = args;

  const agente = await lerAgente(admin, orgId, agentId);
  if (!agente) return { ok: false, error: "not_found" };
  if (agente.archived_at) return { ok: false, error: "agent_archived" };

  const { data: origem } = await admin
    .from("ai_agent_versions")
    .select(VERSION_COLUMNS)
    .eq("id", versionId)
    .eq("organization_id", orgId)
    .eq("agent_id", agentId)
    .maybeSingle();
  if (!origem) return { ok: false, error: "version_not_found" };
  const src = origem as unknown as LinhaDaVersao;

  const invalidas = ferramentasInvalidas(src.tool_ids);
  if (invalidas.length > 0) {
    return { ok: false, error: "tool_id_invalid", details: { invalid: invalidas } };
  }

  const escopo = await validarEscopoDaVersao(admin, orgId, {
    provider: src.provider, credential_id: src.credential_id,
    channel_session_id: src.channel_session_id, pipeline_ids: src.pipeline_ids ?? [],
    knowledge_source_ids: src.knowledge_source_ids ?? [], skill_names: src.skill_names,
  });
  if (!escopo.ok) {
    return { ok: false, error: codigoDoEscopo(escopo), message: mensagemDoEscopo(escopo) };
  }

  const autoridade = await autoridadeDaEdicao(ator);
  if (!autoridade.ok) return autoridade;
  const reference = await referenciaTecnica(admin, orgId, agentId);
  if (!reference) return { ok: false, error: "configuracao_ia_indisponivel" };
  if (!(await podeAlterarTecnicaDeVersao({
    via: autoridade.via, authUserId: ator.userId, organizationId: orgId,
    anteriorDoServidor: reference, propostaValidada: src,
  }))) return { ok: false, error: "forbidden_platform_ai" };
  const validated = versionCreateSchema.safeParse(linhaDoRascunhoClonado(src));
  if (!validated.success) return { ok: false, error: "validation_failed", details: validated.error.flatten() };
  const { data: criada, error } = await admin.rpc("fn_elus_ai_version_create_guarded", {
    p_org: orgId, p_agent: agentId, p_payload: { ...validated.data, created_by: ator.userId },
    p_platform_bypass: autoridade.platformBypass,
  });
  const erro = erroDaEscrita(criada, error);
  if (erro) return { ok: false, error: erro };
  if (typeof criada.id !== "string" || typeof criada.version_number !== "number") return { ok: false, error: "internal_error" };
  const criadaId = criada.id;
  const criadaNumero = criada.version_number;

  const r = await publishAgentVersion(admin, {
    orgId,
    agentId,
    versionId: criadaId,
    quemPublicou: { actorUserId: ator.userId, actorApiTokenId: ator.apiTokenId, requestId: ator.requestId },
  });
  if (!r.ok) {
    await admin
      .from("ai_agent_versions")
      .delete()
      .eq("id", criadaId)
      .eq("organization_id", orgId)
      .eq("status", "draft");
    return publicacaoQueNaoEntrou(r, args);
  }

  registrarPublicacao(admin, orgId, r);
  void audit({
    action: "ai_agent.reverted",
    actorUserId: ator.userId,
    actorApiTokenId: ator.apiTokenId,
    organizationId: orgId,
    resourceType: "ai_agent",
    resourceId: agentId,
    requestId: ator.requestId,
    metadata: {
      from_version_id: versionId,
      new_version_id: criadaId,
      new_version_number: criadaNumero,
      previous_version_id: r.previous_version_id,
    },
  });

  return {
    ok: true,
    data: { new_version_id: criadaId, new_version_number: criadaNumero, previous_version_id: r.previous_version_id },
  };
}
