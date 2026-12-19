import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const routes = [
  "app/api/v1/ai/agents/route.ts",
  "app/api/v1/ai/agents/[id]/versions/route.ts",
  "app/api/v1/ai/agents/[id]/versions/[vid]/route.ts",
];

for (const route of routes) {
  test(`governança declarada antes da mutação técnica: ${route}`, () => {
    const source = readFileSync(route, "utf8");
    const guard = source.indexOf("await podeAlterarTecnicaDeVersao(");
    const mutation = route.includes("[vid]")
      ? source.indexOf('admin.rpc("fn_elus_ai_version_patch_guarded"', guard)
      : route.includes("/versions/")
        ? source.indexOf('admin.rpc("fn_elus_ai_version_create_guarded"', guard)
        : source.indexOf('admin.rpc("fn_elus_ai_agent_create_guarded"', guard);
    assert.ok(guard >= 0, "rota sem fronteira de autorização técnica");
    assert.ok(mutation > guard, "escrita anterior à verificação técnica");
    assert.match(source, /forbidden_platform_ai/);
  });
}

test("fronteira de preflight não substitui a atomicidade do RPC", () => {
  const helper = readFileSync("lib/elus360/ai-managed/authorize-version-write.ts", "utf8");
  assert.match(helper, /não substitui o gate transacional contra revogação/i);
});

test("server action cria agente e draft apenas via RPC atômico", () => {
  const source = readFileSync("app/app/ai/agents/[id]/_actions.ts", "utf8");
  const start = source.indexOf("export async function createMcpAgentAction(");
  assert.ok(start >= 0, "createMcpAgentAction ausente");
  const action = source.slice(start);
  assert.match(action, /fn_elus_ai_agent_create_guarded/);
  assert.doesNotMatch(action, /\.from\("ai_agent_versions"\)\.insert\(/);
  const helper = readFileSync("lib/auth/escritaDeAdminOuRecusa.ts", "utf8");
  assert.match(source, /import \{ escritaDeAdminOuRecusa \} from "@\/lib\/auth\/escritaDeAdminOuRecusa"/);
  assert.match(helper, /await requirePlatformAdminEscrita\(\)/);
  assert.match(helper, /err instanceof EscritaDePlatformAdminNegada/);
  assert.match(action, /const guard = await ensureAdmin\(\)/);
  // Verifica a ordem do código efetivo, sem exigir uma IIFE dentro do argumento
  // da RPC. A prova dos caminhos de sucesso/recusa é feita pelo teste Vitest
  // elus360-create-agent-bypass.test.ts; a prova do lock/revogação é PostgreSQL.
  const init = action.indexOf("let platformBypass = false;");
  const platform = action.indexOf("if (podeGerenciarIaDaPlataforma(authUser))", init);
  const mfa = action.indexOf("await escritaDeAdminOuRecusa()", platform);
  const refuse = action.indexOf("if (!autorizado.ok) return", mfa);
  const allow = action.indexOf("platformBypass = true;", refuse);
  const rpc = action.indexOf('await admin.rpc(', allow);
  const bypass = action.indexOf("p_platform_bypass: platformBypass", rpc);
  assert.ok(init >= 0 && platform > init && mfa > platform &&
    refuse > mfa && allow > refuse && rpc > allow && bypass > rpc,
    "bypass só é habilitado após verificação full/MFA e recusa nomeada, antes da RPC");
});

test("UI e MCP delegam rascunhos ao mesmo serviço autorizado, sem escrita direta", () => {
  const source = readFileSync("app/app/ai/agents/[id]/_actions.ts", "utf8");
  const start = source.indexOf("export async function saveAgentDraftAction(");
  const end = source.indexOf("export async function publishAgentAction(", start);
  assert.ok(start >= 0 && end > start, "fronteira da action não encontrada");
  const action = source.slice(start, end);
  const guard = action.indexOf("await ensureAdmin()");
  const delegate = action.indexOf("await salvarRascunhoDaVersao(admin,");
  assert.ok(guard >= 0 && delegate > guard, "UI deve autorizar antes de delegar");
  assert.match(action, /if \(!guard\.ok\) return guard;/);
  assert.match(action, /orgId: activeOrg\.orgId, agentId, payload/);
  assert.match(action, /ator: \{ userId: authUser\.id, apiTokenId: null, requestId \}/);
  assert.doesNotMatch(action, /\.from\("ai_agent_versions"\)\s*\.(?:update|insert)\(/);
  assert.doesNotMatch(action, /gravarCadastroDoAgente/);
  const mcp = readFileSync("lib/mcp/tools/agentes.ts", "utf8");
  assert.match(mcp, /const carregarEdicao = \(\) => import\("@\/lib\/ai\/agents\/edicao"\)/);
  assert.match(mcp, /return \{ userId: null, apiTokenId: ctx\.apiTokenId, requestId: ctx\.requestId \}/);
  const call = mcp.indexOf(".salvarRascunhoDaVersao(ctx.supabase,");
  assert.ok(call >= 0, "MCP sem delegação protegida");
  const params = mcp.slice(call, mcp.indexOf("});", call) + 3);
  assert.match(params, /orgId: ctx\.organizationId/);
  assert.match(params, /ator: ator\(ctx\)/);
});

test("editor compartilhado exige preflight e RPC transacional em ambos os caminhos", () => {
  const source = readFileSync("lib/ai/agents/edicao.ts", "utf8");
  const start = source.indexOf("export async function salvarRascunhoDaVersao(");
  const end = source.indexOf("function registrarPublicacao(", start);
  assert.ok(start >= 0 && end > start);
  const action = source.slice(start, end);
  const authority = action.indexOf("await autoridadeDaEdicao(ator)");
  const deny = action.indexOf("if (!autoridade.ok) return autoridade;", authority);
  const guardPatch = action.indexOf("await podeAlterarTecnicaDeVersao(", deny);
  const rpcPatch = action.indexOf('admin.rpc("fn_elus_ai_draft_save_guarded"', guardPatch);
  const guardCreate = action.indexOf("await podeAlterarTecnicaDeVersao(", rpcPatch);
  const rpcCreate = action.indexOf('admin.rpc("fn_elus_ai_draft_save_guarded"', guardCreate);
  assert.ok(authority >= 0 && deny > authority && guardPatch > deny && rpcPatch > guardPatch &&
    guardCreate > rpcPatch && rpcCreate > guardCreate, "cada caminho exige autoridade, preflight e RPC");
  assert.match(action.slice(guardPatch, rpcPatch), /forbidden_platform_ai/);
  assert.match(action.slice(guardCreate, rpcCreate), /forbidden_platform_ai/);
  assert.match(action.slice(rpcPatch, guardCreate), /p_mode: "patch"/);
  assert.match(action.slice(rpcCreate), /p_mode: "create"/);
  assert.equal((action.match(/p_platform_bypass: autoridade\.platformBypass/g) ?? []).length, 2);
  assert.equal((action.match(/p_agent_patch: cadastroPatch/g) ?? []).length, 2);
  assert.doesNotMatch(action, /\.from\("ai_agent_versions"\)\s*\.(?:update|insert)\(/);
  assert.doesNotMatch(action, /gravarCadastroDoAgente/);
  assert.match(action, /\.eq\("id", rascunhoVigente\.id\)\.eq\("agent_id", agentId\)\.eq\("organization_id", orgId\)/);
  const a = source.slice(source.indexOf("async function autoridadeDaEdicao("), source.indexOf("async function referenciaTecnica("));
  assert.match(a, /return \{ ok: true, via: "token", platformBypass: false \}/);
  assert.match(a, /if \(!user \|\| user\.id !== ator\.userId\) return \{ ok: false, error: "unauthenticated" \}/);
  assert.match(a, /if \(!podeGerenciarIaDaPlataforma\(user\)\) return \{ ok: true, via: "session", platformBypass: false \}/);
  assert.match(a, /const permitido = await escritaDeAdminOuRecusa\(\);\s*if \(!permitido\.ok\) return permitido;\s*return \{ ok: true, via: "session", platformBypass: true \}/);
  const helper = readFileSync("lib/auth/escritaDeAdminOuRecusa.ts", "utf8");
  assert.match(helper, /await requirePlatformAdminEscrita\(\)/);
  assert.match(helper, /err instanceof EscritaDePlatformAdminNegada/);
});

test("reversão também exige escopo, autoridade e criação protegida antes da publicação", () => {
  const source = readFileSync("lib/ai/agents/edicao.ts", "utf8");
  const start = source.indexOf("export async function reverterParaVersao(");
  assert.ok(start >= 0);
  const action = source.slice(start);
  const scope = action.indexOf("await validarEscopoDaVersao(");
  const authority = action.indexOf("await autoridadeDaEdicao(ator)");
  const guard = action.indexOf("await podeAlterarTecnicaDeVersao(");
  const rpc = action.indexOf('admin.rpc("fn_elus_ai_version_create_guarded"');
  const publish = action.indexOf("await publishAgentVersion(");
  assert.ok(scope >= 0 && authority > scope && guard > authority && rpc > guard && publish > rpc);
  assert.match(action.slice(guard, rpc), /forbidden_platform_ai/);
  assert.match(action.slice(rpc, publish), /p_platform_bypass: autoridade\.platformBypass/);
  assert.doesNotMatch(action, /\.from\("ai_agent_versions"\)\s*\.(?:update|insert)\(/);
});

test("workflow de governança monitora alterações no editor", () => {
  const workflow = readFileSync(".github/workflows/elus360-ai-autonomy-triple.yml", "utf8");
  assert.match(workflow, /app\/app\/ai\/agents\/\[id\]\/_actions\.ts/);
  assert.match(workflow, /lib\/ai\/agents\/edicao\.ts/);
  assert.match(workflow, /lib\/mcp\/tools\/agentes\.ts/);
});

test("banco descartável testa rollback após erro de cadastro e sucesso conjunto", () => {
  const sql = readFileSync("tests/operational/elus360-ai-autonomy-postgres.sql", "utf8");
  assert.match(sql, /FAIL_version_survived_metadata_failure/);
  assert.match(sql, /FAIL_atomic_metadata_success/);
  assert.match(sql, /EXCEPTION WHEN check_violation/);
});

test("portas de configuração técnica mantêm preflight de autorização por tenant", () => {
  const routes = [
    ["app/api/v1/ai/providers/route.ts", "decidirEscritaTecnicaIa(", "recusaConfiguracaoDeIa("],
    ["app/api/v1/ai/credentials/route.ts", "recusaConfiguracaoDeIa("],
    ["app/api/v1/ai/credentials/[id]/route.ts", "recusaConfiguracaoDeIa("],
    ["app/api/v1/ai/knowledge/provedor/route.ts", "recusaConfiguracaoDeIa("],
  ];
  for (const [path, ...guards] of routes) {
    const source = readFileSync(path, "utf8");
    for (const guard of guards) {
      assert.ok(source.includes(guard), `${path}: ausência da verificação ${guard}`);
    }
    assert.match(source, /organization|orgId|\.orgId|\.organization_id/i,
      `${path}: não foi possível identificar escopo de tenant`);
  }
});

test("corrida SQL exercita ambas as ordens sem usar produção", () => {
  const source = readFileSync(
    "tests/operational/elus360-ai-autonomy-concurrency.sh", "utf8");
  assert.match(source, /FAIL_concurrent_RPC_revocation/);
  assert.match(source, /FAIL_concurrent_write_before_revoke/);
  assert.match(source, /FAIL_revocation_after_write_not_applied/);
});


test("providers PUT/PATCH gravam somente via RPC transacional de grants", () => {
  const source = readFileSync("app/api/v1/ai/providers/route.ts", "utf8");
  const put = source.slice(source.indexOf("export async function PUT("),
    source.indexOf("export async function PATCH("));
  const patch = source.slice(source.indexOf("export async function PATCH("));
  assert.match(put, /fn_elus_ai_purpose_binding_write_guarded/);
  assert.match(patch, /fn_elus_ai_default_write_guarded/);
  assert.doesNotMatch(put, /\.from\("ai_purpose_bindings"\)\s*\.(?:insert|upsert|update)\(/);
  assert.match(put, /languages: proposta\.languages/);
  assert.match(put, /languages: anterior\.languages/);
  assert.ok(put.indexOf("escolha_incompleta") < put.indexOf("fn_elus_ai_purpose_binding_write_guarded"));
  assert.doesNotMatch(patch, /\.from\("organizations"\)\s*\.update\(/);
  assert.match(put, /requirePlatformAdminEscrita/);
  assert.match(patch, /requirePlatformAdminEscrita/);
});

test("credenciais reutilizam cifragem e RPC transacional, com refresh estreito", () => {
  const helper = readFileSync("lib/ai/credenciais/guardar.ts", "utf8");
  const sql = readFileSync("supabase/migrations/20261028235959_9900_elus_ai_autonomy_guarded.sql", "utf8");
  const refresh = readFileSync("lib/ai/credenciais/login-codex.ts", "utf8");
  const change = readFileSync("app/api/v1/ai/credentials/[id]/route.ts", "utf8");
  assert.equal((helper.match(/fn_elus_ai_credential_write_guarded/g) ?? []).length, 2);
  assert.match(change, /fn_elus_ai_credential_write_guarded/);
  assert.match(refresh, /automatedRenewal: true/);
  assert.match(helper, /automatedRenewal === true \? "refresh_login" : "update"/);
  assert.match(sql, /elus_ai_credential_refresh_restricted/);
  assert.match(sql, /p_op <> 'refresh_login'/);
});

test("novos RPCs têm permissão apenas para service_role", () => {
  const sql = readFileSync("supabase/migrations/20261028235959_9900_elus_ai_autonomy_guarded.sql", "utf8");
  for (const rpc of ["purpose_binding_write", "default_write", "credential_write"]) {
    assert.match(sql, new RegExp("create or replace function public\\.fn_elus_ai_" + rpc + "_guarded"));
    assert.match(sql, new RegExp("grant execute on function public\\.fn_elus_ai_" + rpc +
      "_guarded\\([\\s\\S]*?\\) to service_role;"));
  }
});
