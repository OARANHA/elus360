#!/usr/bin/env node
/**
 * ELUS360 — continuidade de upstream.
 *
 * `inspect` é somente leitura de refs/worktree: compara a camada ELUS com uma
 * release oficial já buscada e usa `git merge-tree` com object directory
 * descartável para prever conflitos sem iniciar merge. `fetch-ref` apenas
 * busca a tag oficial para o namespace isolado; nunca faz checkout, merge,
 * push, migration, build ou deploy.
 *
 * Saída: 0 = merge previsto limpo sem caminhos sujeitos às políticas; 2 =
 * proveniência pendente, conflito ou revisão de contrato; 3 = pré-condição recusada.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = join(ROOT, "config", "elus360-upstream-sync.json");
const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const SHA = /^[0-9a-f]{40}$/;
const KNOWN_REFUSALS = new Set([
  "argumentos_invalidos",
  "versao_invalida",
  "config_invalida",
  "origin_divergente",
  "upstream_divergente",
  "tag_oficial_nao_preparada",
  "base_integrada_ausente",
  "base_nao_ancestral_da_release",
  "sha_esperado_divergente",
  "git_merge_tree_invalido",
  "release_nao_progressiva",
]);

function loadConfig() {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (parsed?.schema_version !== 1 || !parsed.integrated_upstream?.commit || !parsed.upstream?.ref_namespace ||
        !Array.isArray(parsed.conflict_policy) || parsed.conflict_policy.length === 0 ||
        !parsed.conflict_policy.every((entry) => entry &&
          ["pattern", "decision", "rule"].every((key) =>
            typeof entry[key] === "string" && entry[key].trim().length > 0))) {
      throw new Error("shape");
    }
    return parsed;
  } catch {
    throw new Error("config_invalida");
  }
}

function gitText(args, options = {}) {
  return execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  }).trim();
}

function isAncestor(ancestor, descendant) {
  return spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
    cwd: ROOT,
    stdio: "ignore",
    timeout: 20_000,
  }).status === 0;
}

function normalizeGitHubRepository(url) {
  let value = String(url ?? "").trim();
  value = value.replace(/^https:\/\/git-manager\.devin\.ai\/proxy\/github\.com\//i, "https://github.com/");
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(value);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

function remoteUrlCandidates(raw) {
  const rawUrls = raw.split("\n");
  const resetAwareUrls = [];
  for (const value of rawUrls) {
    if (value === "") resetAwareUrls.length = 0;
    else resetAwareUrls.push(value);
  }
  return [rawUrls[0] ?? "", resetAwareUrls[0] ?? ""];
}

function requireRemote(name, expected) {
  const candidates = remoteUrlCandidates(gitText(["config", "--get-all", `remote.${name}.url`]));
  for (const configured of new Set(candidates)) {
    const actual = normalizeGitHubRepository(configured);
    if (actual !== expected.toLowerCase()) throw new Error(`${name}_divergente`);
  }
}

function parseRelease(value) {
  const match = TAG.exec(value ?? "");
  if (!match) throw new Error("versao_invalida");
  return { release: value, version: match.slice(1).map(Number) };
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a.version[i] !== b.version[i]) return a.version[i] - b.version[i];
  }
  return 0;
}

function peelCommit(ref) {
  try {
    const sha = gitText(["rev-parse", "--verify", `${ref}^{commit}`]);
    if (!SHA.test(sha)) throw new Error("sha");
    return sha;
  } catch {
    throw new Error("tag_oficial_nao_preparada");
  }
}

function listPreparedReleases(namespace) {
  const raw = gitText([
    "for-each-ref",
    "--format=%(refname)%09%(*objectname)%09%(objectname)",
    namespace,
  ]);
  if (!raw) return [];
  return raw.split("\n").flatMap((line) => {
    const [ref, peeled, object] = line.split("\t");
    const release = ref.slice(namespace.length);
    const parsed = TAG.exec(release);
    const commit = peeled || object;
    if (!parsed || !SHA.test(commit ?? "")) return [];
    return [{ release, version: parsed.slice(1).map(Number), commit, ref }];
  });
}

function pathsChanged(from, to) {
  const raw = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", from, to], {
    cwd: ROOT,
    encoding: "buffer",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
  });
  return raw.toString("utf8").split("\0").filter(Boolean).sort();
}

function objectDirectory() {
  const common = gitText(["rev-parse", "--git-common-dir"]);
  const commonAbsolute = isAbsolute(common) ? common : resolve(ROOT, common);
  return join(commonAbsolute, "objects");
}

function parseMergeTreeOutput(buffer) {
  const fields = buffer.toString("utf8").split("\0");
  const tree = fields[0];
  if (!SHA.test(tree ?? "")) throw new Error("git_merge_tree_invalido");
  const conflicted = [];
  for (let index = 1; index < fields.length; index += 1) {
    if (fields[index] === "") break;
    conflicted.push(fields[index]);
  }
  return { tree, conflicted };
}

function predictMerge(head, target, mergeBase) {
  const scratch = mkdtempSync(join(tmpdir(), "elus-upstream-objects-"));
  try {
    const alternates = [objectDirectory(), process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES]
      .filter(Boolean)
      .join(":");
    const result = spawnSync("git", [
      "merge-tree",
      "--write-tree",
      "--name-only",
      "-z",
      "--merge-base",
      mergeBase,
      head,
      target,
    ], {
      cwd: ROOT,
      encoding: "buffer",
      env: {
        ...process.env,
        GIT_OBJECT_DIRECTORY: scratch,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates,
      },
      timeout: 120_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error || result.signal || ![0, 1].includes(result.status)) {
      throw new Error("git_merge_tree_invalido");
    }
    const parsed = parseMergeTreeOutput(result.stdout);
    return { ...parsed, clean: result.status === 0 };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function patternMatches(pattern, path) {
  if (pattern.endsWith("/")) return path.startsWith(pattern);
  if (!pattern.includes("*")) return pattern === path;
  const regex = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
  return regex.test(path);
}

function policiesFor(path, config) {
  return (config.conflict_policy ?? []).filter((entry) => patternMatches(entry.pattern, path));
}

function selectBase(config, targetCommit) {
  const namespace = config.upstream.ref_namespace;
  const declared = config.integrated_upstream;
  if (!SHA.test(declared?.commit ?? "") || !TAG.test(declared?.release ?? "")) {
    throw new Error("base_integrada_ausente");
  }
  if (!isAncestor(declared.commit, targetCommit)) throw new Error("base_nao_ancestral_da_release");

  // A base declarada é uma afirmação semântica: o overlay já foi aplicado sobre
  // ela. Antes do merge de proveniência ela NÃO é ancestral do HEAD; nesse
  // estado uma release oficial mais antiga (ex.: v1.94) não pode virar base só
  // por ser ancestral — foi exatamente essa regressão que gerou falso conflito.
  if (!isAncestor(declared.commit, "HEAD")) {
    return {
      release: declared.release,
      commit: declared.commit,
      ref: `${namespace}${declared.release}`,
      source: "declared_provenance_not_yet_in_git_ancestry",
      repair_required: true,
    };
  }

  // O merge-base é a prova de integração que sobrevive a clones novos. Refs
  // isoladas são conveniência local e não precisam existir para identificar o
  // upstream já incorporado; quando existem, servem para nomear a release.
  const mergeBase = gitText(["merge-base", "HEAD", targetCommit]);
  if (!SHA.test(mergeBase) || !isAncestor(declared.commit, mergeBase)) {
    throw new Error("base_nao_ancestral_da_release");
  }
  if (mergeBase === declared.commit) {
    return {
      release: declared.release,
      commit: declared.commit,
      ref: `${namespace}${declared.release}`,
      source: "git_merge_base",
      repair_required: false,
    };
  }
  const prepared = listPreparedReleases(namespace)
    .filter((item) => item.commit === mergeBase)
    .sort((a, b) => compareVersions(b, a));
  if (prepared.length) {
    return {
      ...prepared[0],
      source: "git_merge_base",
      repair_required: false,
    };
  }
  return {
    release: null,
    commit: mergeBase,
    ref: null,
    source: "git_merge_base_without_local_release_ref",
    repair_required: false,
  };
}

function parsePairs(args, command, allowed) {
  if (args.length % 2) throw new Error("argumentos_invalidos");
  const result = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    if (!allowed.includes(flag) || result.has(flag) || !value) throw new Error("argumentos_invalidos");
    result.set(flag, value);
  }
  if (command === "inspect" && !result.has("--target")) throw new Error("argumentos_invalidos");
  if (command === "fetch-ref" && !result.has("--release")) throw new Error("argumentos_invalidos");
  return result;
}

function inspect(config, targetRelease) {
  const parsedTarget = parseRelease(targetRelease);
  const targetRef = `${config.upstream.ref_namespace}${parsedTarget.release}`;
  const targetCommit = peelCommit(targetRef);
  const head = gitText(["rev-parse", "--verify", "HEAD^{commit}"]);
  const base = selectBase(config, targetCommit);
  const baseVersion = base.version ?? (base.release ? parseRelease(base.release).version : null);
  if (targetCommit === base.commit || (baseVersion && compareVersions(parsedTarget, { version: baseVersion }) <= 0)) {
    throw new Error("release_nao_progressiva");
  }

  const mergeBase = gitText(["merge-base", head, targetCommit]);
  const overlayPaths = pathsChanged(base.commit, head);
  const upstreamPaths = pathsChanged(base.commit, targetCommit);
  const upstreamSet = new Set(upstreamPaths);
  const overlappingPaths = overlayPaths.filter((path) => upstreamSet.has(path));
  const prediction = predictMerge(head, targetCommit, base.commit);
  const conflicts = prediction.conflicted.map((path) => ({
    path,
    policies: policiesFor(path, config).map(({ decision, rule }) => ({ decision, rule })),
  }));
  const conflictPathSet = new Set(prediction.conflicted);
  const automaticallyMergedOverlaps = overlappingPaths.filter((path) => !conflictPathSet.has(path)).length;
  // Revisar também o delta upstream sem conflito ou sobreposição: uma rota ou
  // serviço novo pode introduzir outra escrita sem passar pelos guards ELUS.
  const overlaySet = new Set(overlayPaths);
  const contractReview = upstreamPaths.flatMap((path) => {
    const policies = policiesFor(path, config).map(({ decision, rule }) => ({ decision, rule }));
    return policies.length ? [{
      path,
      overlaps_overlay: overlaySet.has(path),
      textual_conflict: conflictPathSet.has(path),
      policies,
    }] : [];
  });
  const reviewRequired = base.repair_required || !prediction.clean || contractReview.length > 0;

  return {
    report: {
      schema_version: 1,
      tool: "elus360-upstream-sync",
      mode: "read_only_merge_prediction",
      object_database: "descartavel; nenhum ref, arquivo ou indice alterado",
      head_sha: head,
      target: { release: parsedTarget.release, commit: targetCommit, ref: targetRef },
      base: {
        release: base.release,
        commit: base.commit,
        source: base.source,
      },
      ancestry: {
        git_merge_base: mergeBase,
        repair_required: base.repair_required,
        integrated_upstream_is_head_ancestor: !base.repair_required,
        warning: base.repair_required
          ? "A camada ELUS declara esta base como já integrada, mas o commit upstream ainda não é pai de merge do HEAD. Sem o merge -s ours de proveniência, o Git usa uma base antiga e transforma upstream já integrado em falso conflito."
          : null,
      },
      counts: {
        elus_overlay_paths: overlayPaths.length,
        upstream_delta_paths: upstreamPaths.length,
        overlapping_paths: overlappingPaths.length,
        predicted_conflict_paths: conflicts.length,
        automatically_merged_overlay_paths: automaticallyMergedOverlaps,
        contract_review_paths: contractReview.length,
      },
      overlapping_paths: overlappingPaths,
      contract_review: {
        required: contractReview.length > 0,
        paths: contractReview,
        note: "Triagem por política de caminho, não prova semântica; caminhos não classificados não estão automaticamente aprovados.",
      },
      predicted_merge: {
        clean: prediction.clean,
        result_tree: prediction.tree,
        conflicts,
      },
      limits: [
        "Previsão textual do Git; não prova compatibilidade semântica, TypeScript, RLS, migrations ou runtime.",
        "A publicação da release deve ser conferida no GitHub oficial antes da integração.",
        "Nenhum merge, migration, build, push ou deploy foi executado.",
      ],
      next_steps: base.repair_required
        ? [
            "Criar branch de integração a partir da main revisada.",
            "Registrar proveniência com git merge -s ours da base integrada, sem alterar arquivos.",
            "Integrar a branch por merge commit — squash/rebase descartam a proveniência.",
          ]
        : [
            "Criar branch upgrade/deskcommcrm-<release>.",
            "Executar git merge --no-ff da ref upstream namespaced e resolver conflitos textuais.",
            "Revisar os contratos listados em contract_review, inclusive sem conflito textual.",
            "Reconciliar supabase/baseline.sql e hostgator-setup-kit conforme config/elus360-upstream-sync.json.",
            "Rodar gates dirigidos do overlay ELUS e abrir PR sem auto-merge/deploy.",
          ],
    },
    exitCode: reviewRequired ? 2 : 0,
  };
}

function fetchRef(config, release, expectedSha) {
  const parsed = parseRelease(release);
  if (!SHA.test(expectedSha ?? "")) throw new Error("sha_esperado_divergente");
  const sourceRef = `refs/tags/${parsed.release}`;
  const destinationRef = `${config.upstream.ref_namespace}${parsed.release}`;
  const temporaryRef = `refs/elus-upstream/tmp/fetch-${randomUUID()}`;
  const cleanup = () => spawnSync("git", ["update-ref", "-d", temporaryRef], { cwd: ROOT, stdio: "ignore" });
  const fetched = spawnSync("git", [
    "fetch",
    "--no-tags",
    "--refmap=",
    "upstream",
    `${sourceRef}:${temporaryRef}`,
  ], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (fetched.error || fetched.status !== 0) {
    cleanup();
    throw new Error("tag_oficial_nao_preparada");
  }
  const commit = peelCommit(temporaryRef);
  if (commit !== expectedSha) {
    cleanup();
    throw new Error("sha_esperado_divergente");
  }
  const objectId = gitText(["rev-parse", "--verify", temporaryRef]);
  const updated = spawnSync("git", ["update-ref", destinationRef, objectId], { cwd: ROOT, stdio: "ignore" });
  cleanup();
  if (updated.status !== 0) throw new Error("tag_oficial_nao_preparada");
  return {
    schema_version: 1,
    tool: "elus360-upstream-sync",
    mode: "fetch_ref_only",
    release: parsed.release,
    commit,
    ref: destinationRef,
    note: "Tag oficial disponível em namespace isolado; nenhuma tag local ELUS foi sobrescrita e nenhum checkout/merge ocorreu.",
  };
}

function usage() {
  return [
    "Uso:",
    "  node scripts/elus360-upstream-sync.mjs inspect --target v1.137.0",
    "  node scripts/elus360-upstream-sync.mjs fetch-ref --release v1.137.0 --expected-sha SHA40",
    "",
    "Antes do inspect, busque a release com fetch-ref ou git fetch no namespace refs/elus-upstream/tags/.",
  ].join("\n");
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "--help" || command === "help") {
    process.stdout.write(usage() + "\n");
    return 0;
  }
  const config = loadConfig();
  requireRemote("origin", config.fork.repository);
  requireRemote("upstream", config.upstream.repository);

  if (command === "inspect") {
    const flags = parsePairs(args, command, ["--target"]);
    const { report, exitCode } = inspect(config, flags.get("--target"));
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return exitCode;
  }
  if (command === "fetch-ref") {
    const flags = parsePairs(args, command, ["--release", "--expected-sha"]);
    const report = fetchRef(config, flags.get("--release"), flags.get("--expected-sha"));
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return 0;
  }
  throw new Error("argumentos_invalidos");
}

try {
  process.exitCode = main();
} catch (error) {
  const reason = error instanceof Error ? error.message : "";
  const known = KNOWN_REFUSALS.has(reason) ? reason : "erro_preflight";
  process.stderr.write(JSON.stringify({ ok: false, gate: "preflight", reason: known }) + "\n");
  process.exitCode = 3;
}
