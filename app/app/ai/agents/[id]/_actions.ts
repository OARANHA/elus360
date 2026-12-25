"use server";
/**
 * Server actions para o editor de agent (Spec 12 §3 / S-13.11).
 *
 * `saveAgentDraftAction`  — admin. Cria/atualiza version draft.
 *   Estratégia: se já existir uma draft pro agent, PATCH nela (evita explosão
 *   de versões para edits incrementais). Senão, POST cria nova draft com
 *   version_number = max+1.
 *
 * `publishAgentAction`    — admin. Publica via `fn_publish_ai_agent_version`.
 *
 * `createMcpAgentAction`  — admin. Cria agent kind=mcp_agent + v1 draft (rota
 *   POST /api/v1/ai/agents Modo B).
 *
 * Todos os actions devolvem o objeto de resultado simples `{ ok, data?, error?, message? }`
 * porque a UI consome direto. Audit é emitido pelas rotas REST onde aplicável;
 * aqui chamamos os handlers internos para reusar a lógica.
 */
import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";

import { audit } from "@/lib/audit";
import { loadAuthUser, mfaEmDivida, resolveActiveOrg } from "@/lib/auth/server";
import { supportWriteError } from "@/lib/impersonate/support";
import { ROLE_RANK } from "@/lib/auth/types";
import { createAdminClient } from "@/lib/supabase/admin";
import { codigoDoEscopo, mensagemDoEscopo, validarEscopoDaVersao } from "@/lib/ai/agents/escopo";
import {
  CODIGO_NOME_DE_AGENTE_EM_USO,
  ehNomeDeAgenteRepetido,
} from "@/lib/ai/agents/nome-repetido";
import {
  agentMcpCreateSchema,
  agentMcpPatchSchema,
  versionCreateSchema,
} from "@/lib/ai/agents/validation";
import { publicarVersao, reverterParaVersao, salvarRascunhoDaVersao } from "@/lib/ai/agents/edicao";
import { podeGerenciarIaDaPlataforma } from "@/lib/elus360/ai-managed/server";
import { escritaDeAdminOuRecusa } from "@/lib/auth/escritaDeAdminOuRecusa";

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A forma de `impressaoDaVersao`: sha256 em hexadecimal. */
const IMPRESSAO_RX = /^[0-9a-f]{64}$/;

type ActionResult<T = void> =
  | { ok: true; data?: T }
  | { ok: false; error: string; message?: string; details?: unknown };

async function ensureAdmin() {
  const authUser = await loadAuthUser();
  if (!authUser) return { ok: false as const, error: "unauthenticated" };
  if (supportWriteError(authUser.support)) return { ok: false as const, error: "forbidden_role" };
  const activeOrg = await resolveActiveOrg(authUser);
  if (!activeOrg) return { ok: false as const, error: "forbidden_tenant" };
  if (ROLE_RANK[activeOrg.role] < ROLE_RANK.admin) {
    return { ok: false as const, error: "forbidden_role" };
  }
  // Publicar versão de agente é escrita de dono: o segundo fator cadastrado vale
  // aqui como vale nas settings.
  if (await mfaEmDivida()) {
    return { ok: false as const, error: "mfa_required" };
  }
  return { ok: true as const, authUser, activeOrg };
}

// ---------------------------------------------------------------------------
// saveAgentDraftAction
// ---------------------------------------------------------------------------

export async function saveAgentDraftAction(
  agentId: string,
  payload: unknown,
  /**
   * Nome, descrição e ordem de preferência — as três colunas que moram em
   * `ai_agents` e que `ai_agent_versions` NÃO tem. Elas viajavam só na criação;
   * em modo edição, `toVersionPayload` era o único construtor do envio e não as
   * incluía. A pessoa digitava o nome, via "Rascunho vN salvo.", publicava com
   * sucesso — e o cartão da lista seguia com o nome antigo, porque nada daquilo
   * era mentira: tudo se referia à VERSÃO, a única coisa realmente gravada.
   * (issue #463)
   */
  cadastro?: unknown,
): Promise<ActionResult<{ version_id: string; version_number: number }>> {
  if (!UUID_RX.test(agentId)) return { ok: false, error: "invalid_request" };
  const guard = await ensureAdmin();
  if (!guard.ok) return guard;
  const { authUser, activeOrg } = guard;

  const parsed = versionCreateSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      error: "validation_failed",
      details: parsed.error.flatten(),
    };
  }
  // Validado ANTES de qualquer escrita, junto do resto. Se o cadastro fosse
  // conferido depois, uma ordem inválida devolveria erro com a versão já
  // gravada; se fosse GRAVADO antes, um escopo inválido devolveria erro com o
  // nome já trocado — a lista mostrando o novo e o editor o velho.
  // `agentMcpPatchSchema` NÃO é a régua da rota REST (essa é `agentPatchSchema`,
  // em lib/ai/guardrails-schema.ts — mais estrita em name/description). É a régua
  // do cadastro do editor MCP, a mesma do formulário (AgentForm.tsx) e alinhada de
  // propósito com `agentMcpCreateSchema`, para criar e editar terem a mesma régua.
  // A afirmação de equivalência com o REST era falsa e ficou parada aqui até o
  // achado #532 medir a divergência.
  const cadastroParsed =
    cadastro === undefined ? null : agentMcpPatchSchema.safeParse(cadastro);
  if (cadastroParsed && !cadastroParsed.success) {
    return { ok: false, error: "validation_failed", details: cadastroParsed.error.flatten() };
  }

  const requestId = randomUUID();
  const admin = createAdminClient();

  // UI e MCP compartilham a mesma autorização e a RPC transacional ELUS.
  const salvo = await salvarRascunhoDaVersao(admin, {
    orgId: activeOrg.orgId, agentId, payload,
    ator: { userId: authUser.id, apiTokenId: null, requestId },
    cadastro: cadastroParsed?.success ? cadastroParsed.data : undefined,
  });
  if (!salvo.ok) return salvo;
  // O cadastro (nome, descrição, ordem) foi gravado NA MESMA transação do
  // rascunho, dentro de `fn_elus_ai_draft_save_guarded`. Não existe o desfecho
  // parcial do upstream ("o rascunho foi salvo, o nome não"): se o nome
  // colidir, a transação inteira volta e a Action responde `agent_name_taken`.
  // A lista só precisa ser revalidada quando a linha de `ai_agents` mudou,
  // comparando com o estado lido antes da escrita.
  const { agente } = salvo.data;
  const cadastroMudou =
    cadastroParsed?.success === true &&
    (["name", "description", "priority"] as const).some((campo) => {
      const novo = cadastroParsed.data[campo];
      return novo !== undefined && (agente[campo] ?? null) !== (novo ?? null);
    });
  if (cadastroMudou) revalidatePath("/app/ai/agents");
  revalidatePath(`/app/ai/agents/${agentId}`);
  return {
    ok: true,
    data: { version_id: salvo.data.version_id, version_number: salvo.data.version_number },
  };
}

// ---------------------------------------------------------------------------
// publishAgentAction
// ---------------------------------------------------------------------------

export async function publishAgentAction(
  agentId: string,
  versionId: string,
  /**
   * A impressão do rascunho que a caixa de publicar mostrou (a página a calcula
   * com `impressaoDaVersao`). OBRIGATÓRIA: pela tela só se publica o que foi
   * visto. Se a linha de agora já não der a mesma, a resposta é `rascunho_mudou`
   * e nada é publicado.
   */
  impressaoVista: string,
): Promise<ActionResult<{ version_id: string; previous_version_id: string | null }>> {
  if (
    !UUID_RX.test(agentId) ||
    !UUID_RX.test(versionId) ||
    typeof impressaoVista !== "string" ||
    !IMPRESSAO_RX.test(impressaoVista)
  ) {
    return { ok: false, error: "invalid_request" };
  }
  const guard = await ensureAdmin();
  if (!guard.ok) return guard;
  const { authUser, activeOrg } = guard;

  const requestId = randomUUID();
  const admin = createAdminClient();

  // Ferramentas aceitas, `fn_publish_ai_agent_version`, `event_log` e a
  // auditoria `ai_agent.published`: `lib/ai/agents/edicao.ts`, a mesma do MCP.
  const r = await publicarVersao(admin, {
    orgId: activeOrg.orgId,
    agentId,
    versionId,
    ator: { userId: authUser.id, apiTokenId: null, requestId },
    impressaoVista,
  });
  if (!r.ok) return r;

  revalidatePath(`/app/ai/agents/${agentId}`);
  revalidatePath("/app/ai/agents");
  return {
    ok: true,
    data: { version_id: r.data.version_id, previous_version_id: r.data.previous_version_id },
  };
}

// ---------------------------------------------------------------------------
// revertToVersionAction
// ---------------------------------------------------------------------------
//
// Cria uma nova draft idêntica a `versionId` e a publica imediatamente. O
// fluxo é: clone → INSERT draft v(max+1) → publishAgentVersion. Audit
// `ai_agent.reverted` registra a ponta original. Mesma validação de tools do
// publish original (espelha publish/route.ts).

export async function revertToVersionAction(
  agentId: string,
  versionId: string,
): Promise<
  ActionResult<{
    new_version_id: string;
    new_version_number: number;
    previous_version_id: string | null;
  }>
> {
  if (!UUID_RX.test(agentId) || !UUID_RX.test(versionId)) {
    return { ok: false, error: "invalid_request" };
  }
  const guard = await ensureAdmin();
  if (!guard.ok) return guard;
  const { authUser, activeOrg } = guard;

  const requestId = randomUUID();
  const admin = createAdminClient();

  // Clonar a origem num rascunho novo, publicar, apagar o clone se a
  // publicação recusar, `ai_agent.reverted`: `lib/ai/agents/edicao.ts`.
  const r = await reverterParaVersao(admin, {
    orgId: activeOrg.orgId,
    agentId,
    versionId,
    ator: { userId: authUser.id, apiTokenId: null, requestId },
  });
  if (!r.ok) return r;

  revalidatePath(`/app/ai/agents/${agentId}`);
  revalidatePath("/app/ai/agents");
  return { ok: true, data: r.data };
}

// ---------------------------------------------------------------------------
// createMcpAgentAction (página /ai/agents/new)
// ---------------------------------------------------------------------------

export async function createMcpAgentAction(
  payload: unknown,
): Promise<ActionResult<{ agent_id: string }>> {
  const guard = await ensureAdmin();
  if (!guard.ok) return guard;
  const { authUser, activeOrg } = guard;

  const parsed = agentMcpCreateSchema.safeParse(payload);
  if (!parsed.success) {
    return { ok: false, error: "validation_failed", details: parsed.error.flatten() };
  }

  const requestId = randomUUID();
  const admin = createAdminClient();

  // Antes da primeira escrita: recusado aqui, não sobra agente órfão.
  const escopo = await validarEscopoDaVersao(admin, activeOrg.orgId, parsed.data.version);
  if (!escopo.ok) {
    return { ok: false, error: codigoDoEscopo(escopo), message: mensagemDoEscopo(escopo) };
  }

  // A autorização técnica é reavaliada no banco sob lock.
  // Uma recusa de MFA do Superadmin mantém seu código próprio: não vira false.
  let platformBypass = false;
  if (podeGerenciarIaDaPlataforma(authUser)) {
    const autorizado = await escritaDeAdminOuRecusa();
    if (!autorizado.ok) return { ok: false, error: autorizado.error };
    platformBypass = true;
  }

  // O mesmo RPC protegido da API REST cria agente e versão atomicamente.
  const { mcpAgentDraftRecords } = await import("@/lib/ai/agents/create-draft");
  const records = mcpAgentDraftRecords(
    { orgId: activeOrg.orgId, userId: authUser.id }, parsed.data,
  );
  const { data: created, error: createError } = await admin.rpc(
    "fn_elus_ai_agent_create_guarded",
    {
      p_org: activeOrg.orgId,
      // A RPC 9901 proíbe organization_id/agent_id/version_number/status no
      // payload: ela própria deriva essas colunas sob lock da organização.
      // Espalhar records.agent/version inteiros enviaria metadados internos e
      // provocaria 42501 antes da criação (sem qualquer linha persistida).
      p_agent: {
        id: records.agent.id,
        name: records.agent.name,
        description: records.agent.description,
        model: records.agent.model,
        system_prompt: records.agent.system_prompt,
        kind: "mcp_agent",
        priority: records.agent.priority,
        is_active: false,
        is_default: false,
        created_by: authUser.id,
      },
      p_version: {
        ...parsed.data.version,
        id: records.version.id,
        created_by: authUser.id,
      },
      p_platform_bypass: platformBypass,
    },
  );
  if (ehNomeDeAgenteRepetido(createError)) return { ok: false, error: CODIGO_NOME_DE_AGENTE_EM_USO };
  if (createError || !created || typeof created !== "object" || Array.isArray(created)) {
    return { ok: false, error: "internal_error" };
  }
  if ("error" in created) {
    return { ok: false, error:
      created.error === "forbidden_platform_ai" ? "forbidden_platform_ai" : "configuracao_ia_indisponivel",
    };
  }
  const agentRow = created.agent;
  if (!agentRow || typeof agentRow !== "object" || !("id" in agentRow)) {
    return { ok: false, error: "internal_error" };
  }

  void audit({
    action: "ai_agent.created",
    actorUserId: authUser.id,
    organizationId: activeOrg.orgId,
    resourceType: "ai_agent",
    resourceId: agentRow.id,
    requestId,
    metadata: { kind: "mcp_agent" },
  });

  revalidatePath("/app/ai/agents");
  return { ok: true, data: { agent_id: agentRow.id } };
}
