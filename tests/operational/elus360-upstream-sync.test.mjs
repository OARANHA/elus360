import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/elus360-upstream-sync.mjs");
const CONFIG = resolve(dirname(fileURLToPath(import.meta.url)), "../../config/elus360-upstream-sync.json");

function cmd(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function write(dir, path, content) {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function commitAll(dir, message) {
  cmd(dir, "add", ".");
  cmd(dir, "commit", "-m", message);
  return cmd(dir, "rev-parse", "HEAD");
}


function place(dir, path, content) {
  if (content === null) {
    rmSync(join(dir, path), { force: true });
    return;
  }
  write(dir, path, content);
}

function writeConfig(dir, integratedCommit) {
  const source = JSON.parse(readFileSync(CONFIG, "utf8"));
  source.integrated_upstream.commit = integratedCommit;
  write(dir, "config/elus360-upstream-sync.json", JSON.stringify(source, null, 2) + "\n");
}

function baseFixture(dir) {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(SCRIPT, join(dir, "scripts", "elus360-upstream-sync.mjs"));
  cmd(dir, "init", "-b", "main");
  cmd(dir, "config", "user.name", "ELUS Sync Test");
  cmd(dir, "config", "user.email", "local-test@example.invalid");
  cmd(dir, "remote", "add", "origin", "https://github.com/OARANHA/elus360.git");
  cmd(dir, "remote", "add", "upstream", "https://github.com/melgarafael/DeskcommCRM.git");
}

function fixture({ forkFiles, targetFiles, baseFiles = { "upstream.txt": "base\n" } }) {
  const dir = mkdtempSync(join(tmpdir(), "elus-upstream-sync-"));
  baseFixture(dir);
  for (const [path, content] of Object.entries(baseFiles)) place(dir, path, content);
  writeConfig(dir, "0".repeat(40));
  const integrated = commitAll(dir, "upstream v1.108 fixture");
  writeConfig(dir, integrated);
  cmd(dir, "add", "config/elus360-upstream-sync.json");
  cmd(dir, "commit", "-m", "config fixture");
  const integratedCommit = cmd(dir, "rev-parse", "HEAD");
  cmd(dir, "update-ref", "refs/elus-upstream/tags/v1.108.0", integratedCommit);

  cmd(dir, "checkout", "-b", "upstream-target");
  for (const [path, content] of Object.entries(targetFiles)) place(dir, path, content);
  const target = commitAll(dir, "upstream v1.137 fixture");
  cmd(dir, "update-ref", "refs/elus-upstream/tags/v1.137.0", target);

  cmd(dir, "checkout", "main");
  for (const [path, content] of Object.entries(forkFiles)) place(dir, path, content);
  commitAll(dir, "elus overlay fixture");
  return dir;
}

function preRepairFixture() {
  const dir = mkdtempSync(join(tmpdir(), "elus-upstream-prerepair-"));
  baseFixture(dir);
  write(dir, "produto.txt", "v1.94\n");
  writeConfig(dir, "0".repeat(40));
  commitAll(dir, "upstream v1.94 fixture");

  cmd(dir, "checkout", "-b", "upstream-line");
  write(dir, "produto.txt", "v1.108\n");
  const integrated = commitAll(dir, "upstream v1.108 fixture");
  cmd(dir, "update-ref", "refs/elus-upstream/tags/v1.108.0", integrated);
  write(dir, "produto.txt", "v1.137\n");
  const target = commitAll(dir, "upstream v1.137 fixture");
  cmd(dir, "update-ref", "refs/elus-upstream/tags/v1.137.0", target);

  cmd(dir, "checkout", "main");
  write(dir, "elus.txt", "customização\n");
  writeConfig(dir, integrated);
  commitAll(dir, "elus overlay antes do merge de proveniência");
  return dir;
}

function run(dir, args = ["inspect", "--target", "v1.137.0"]) {
  return spawnSync(process.execPath, [join(dir, "scripts", "elus360-upstream-sync.mjs"), ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function withFixture(factory, body) {
  const dir = factory();
  try { body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("previsão limpa sai 0 e não altera HEAD nem worktree", () => {
  withFixture(() => fixture({
    forkFiles: { "lib/elus360/custom.ts": "export const elus = true;\n" },
    targetFiles: { "docs/guia.md": "novo upstream\n" },
  }), (dir) => {
    const before = cmd(dir, "rev-parse", "HEAD");
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ancestry.repair_required, false);
    assert.equal(report.base.release, "v1.108.0");
    assert.equal(report.predicted_merge.clean, true);
    assert.equal(report.counts.predicted_conflict_paths, 0);
    assert.equal(cmd(dir, "rev-parse", "HEAD"), before);
    assert.equal(cmd(dir, "status", "--porcelain"), "");
  });
});

test("sobreposição textualmente compatível é auto-mesclada, não tratada como conflito", () => {
  withFixture(() => fixture({
    baseFiles: { "compartilhado.txt": "linha1\nlinha2\nlinha3\nlinha4\nlinha5\n" },
    forkFiles: { "compartilhado.txt": "ELUS\nlinha2\nlinha3\nlinha4\nlinha5\n" },
    targetFiles: { "compartilhado.txt": "linha1\nlinha2\nlinha3\nlinha4\nUPSTREAM\n" },
  }), (dir) => {
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.counts.overlapping_paths, 1);
    assert.equal(report.counts.automatically_merged_overlay_paths, 1);
    assert.equal(report.counts.predicted_conflict_paths, 0);
  });
});

test("delta upstream sensível exige revisão mesmo com merge limpo e sem sobreposição", () => {
  withFixture(() => fixture({
    forkFiles: { "lib/elus360/guard.ts": "export const protegido = true;\n" },
    targetFiles: {
      "lib/ai/agents/edicao.ts": "export const novoServico = true;\n",
      "lib/mcp/tools/agentes.ts": "export const novaTool = true;\n",
      "supabase/migrations/20261205160310_9300_nova.sql": "select 1;\n",
      "docs/guia.md": "guia\n",
    },
  }), (dir) => {
    const result = run(dir);
    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.predicted_merge.clean, true);
    assert.equal(report.counts.overlapping_paths, 0);
    assert.equal(report.counts.predicted_conflict_paths, 0);
    assert.equal(report.counts.contract_review_paths, 3);
    assert.equal(report.contract_review.required, true);
    assert.deepEqual(report.contract_review.paths.map((x) => x.path), [
      "lib/ai/agents/edicao.ts",
      "lib/mcp/tools/agentes.ts",
      "supabase/migrations/20261205160310_9300_nova.sql",
    ]);
    assert.ok(report.contract_review.paths.every((x) =>
      !x.overlaps_overlay && !x.textual_conflict && x.policies.length > 0));
    assert.equal(cmd(dir, "status", "--porcelain"), "");
  });
});

test("sobreposição sensível auto-mesclada ainda exige revisão de contrato", () => {
  withFixture(() => fixture({
    baseFiles: { "lib/ai/agents/edicao.ts": "a\nb\nc\nd\ne\n" },
    forkFiles: { "lib/ai/agents/edicao.ts": "ELUS\nb\nc\nd\ne\n" },
    targetFiles: { "lib/ai/agents/edicao.ts": "a\nb\nc\nd\nUPSTREAM\n" },
  }), (dir) => {
    const result = run(dir);
    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.predicted_merge.clean, true);
    assert.equal(report.counts.automatically_merged_overlay_paths, 1);
    assert.equal(report.contract_review.paths.length, 1);
    assert.equal(report.contract_review.paths[0].overlaps_overlay, true);
    assert.equal(report.contract_review.paths[0].textual_conflict, false);
  });
});

test("configuração sem políticas é recusada, não vira falso GREEN", () => {
  withFixture(() => fixture({
    forkFiles: { "elus.txt": "x\n" },
    targetFiles: { "lib/ai/agents/edicao.ts": "nova escrita\n" },
  }), (dir) => {
    const path = join(dir, "config/elus360-upstream-sync.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.conflict_policy = [];
    writeFileSync(path, JSON.stringify(config));
    const result = run(dir);
    assert.equal(result.status, 3);
    assert.equal(JSON.parse(result.stderr).reason, "config_invalida");
  });
});

test("conflito previsto sai 2 com política de resolução da baseline", () => {
  withFixture(() => fixture({
    baseFiles: { "supabase/baseline.sql": "create function base();\n" },
    forkFiles: { "supabase/baseline.sql": "create function elus();\n" },
    targetFiles: { "supabase/baseline.sql": "create function upstream();\n" },
  }), (dir) => {
    const result = run(dir);
    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.predicted_merge.clean, false);
    assert.deepEqual(report.predicted_merge.conflicts.map((x) => x.path), ["supabase/baseline.sql"]);
    assert.equal(report.predicted_merge.conflicts[0].policies[0].decision, "baseline_oficial_mas_migrations_elus_forward");
  });
});

test("base declarada sem merge de proveniência exige reparo, mesmo existindo upstream antigo ancestral", () => {
  withFixture(preRepairFixture, (dir) => {
    const result = run(dir);
    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.base.source, "declared_provenance_not_yet_in_git_ancestry");
    assert.equal(report.ancestry.repair_required, true);
    assert.match(report.ancestry.warning, /merge -s ours/);
  });
});

test("remote upstream não oficial falha fechado", () => {
  withFixture(() => fixture({
    forkFiles: { "elus.txt": "x\n" },
    targetFiles: { "upstream.txt": "y\n" },
  }), (dir) => {
    cmd(dir, "remote", "set-url", "upstream", "https://github.com/outro/DeskcommCRM.git");
    const result = run(dir);
    assert.equal(result.status, 3);
    assert.equal(JSON.parse(result.stderr).reason, "upstream_divergente");
  });
});

test("proxy de autenticação do GitHub é normalizado sem afrouxar dono/repositório", () => {
  withFixture(() => fixture({
    forkFiles: { "elus.txt": "x\n" },
    targetFiles: { "upstream.txt": "y\n" },
  }), (dir) => {
    cmd(dir, "remote", "set-url", "origin", "https://git-manager.devin.ai/proxy/github.com/OARANHA/elus360");
    cmd(dir, "remote", "set-url", "upstream", "https://git-manager.devin.ai/proxy/github.com/melgarafael/DeskcommCRM");
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
  });
});

test("target não preparado falha sem consultar rede nem fazer fetch implícito", () => {
  withFixture(() => fixture({
    forkFiles: { "elus.txt": "x\n" },
    targetFiles: { "upstream.txt": "y\n" },
  }), (dir) => {
    cmd(dir, "update-ref", "-d", "refs/elus-upstream/tags/v1.137.0");
    const before = cmd(dir, "for-each-ref", "refs/elus-upstream/tags");
    const result = run(dir);
    assert.equal(result.status, 3);
    assert.equal(JSON.parse(result.stderr).reason, "tag_oficial_nao_preparada");
    assert.equal(cmd(dir, "for-each-ref", "refs/elus-upstream/tags"), before);
  });
});

test("release que não avança a base integrada falha fechado", () => {
  withFixture(() => fixture({
    forkFiles: { "elus.txt": "x\n" },
    targetFiles: { "upstream.txt": "y\n" },
  }), (dir) => {
    const result = run(dir, ["inspect", "--target", "v1.108.0"]);
    assert.equal(result.status, 3);
    assert.equal(JSON.parse(result.stderr).reason, "release_nao_progressiva");
  });
});

test("clone novo sem ref isolada usa o merge-base upstream já integrado", () => {
  withFixture(() => fixture({
    forkFiles: { "lib/elus360/custom.ts": "export const elus = true;\n" },
    targetFiles: { "docs/guia.md": "novo upstream\n" },
  }), (dir) => {
    const target137 = cmd(dir, "rev-parse", "refs/elus-upstream/tags/v1.137.0^{commit}");
    cmd(dir, "checkout", "upstream-target");
    write(dir, "docs/v138.md", "release seguinte\n");
    const target138 = commitAll(dir, "upstream v1.138 fixture");
    cmd(dir, "update-ref", "refs/elus-upstream/tags/v1.138.0", target138);
    cmd(dir, "checkout", "main");
    cmd(dir, "merge", "--no-ff", "-m", "integrar v1.137 fixture", "refs/elus-upstream/tags/v1.137.0");
    cmd(dir, "update-ref", "-d", "refs/elus-upstream/tags/v1.137.0");

    const result = run(dir, ["inspect", "--target", "v1.138.0"]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.base.commit, target137);
    assert.equal(report.base.release, null);
    assert.equal(report.base.source, "git_merge_base_without_local_release_ref");
    assert.equal(report.overlapping_paths.includes("docs/guia.md"), false);
  });
});

test("renomeações divergentes não produzem contagem negativa de auto-mesclados", () => {
  const content = "a\nb\nc\nd\ne\nf\ng\nh\n";
  withFixture(() => fixture({
    baseFiles: { "dir/arquivo.txt": content },
    forkFiles: { "dir/arquivo.txt": null, "elusdir/arquivo.txt": content },
    targetFiles: { "dir/arquivo.txt": null, "updir/arquivo.txt": content },
  }), (dir) => {
    const result = run(dir);
    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.counts.overlapping_paths, 1);
    assert.equal(report.counts.predicted_conflict_paths, 3);
    assert.equal(report.counts.automatically_merged_overlay_paths, 0);
  });
});

test("fetch-ref ignora refspec forçado de tags e preserva tag ELUS homônima", () => {
  withFixture(() => fixture({
    forkFiles: { "elus.txt": "x\n" },
    targetFiles: { "upstream.txt": "y\n" },
  }), (dir) => {
    const target = cmd(dir, "rev-parse", "refs/elus-upstream/tags/v1.137.0^{commit}");
    const source = join(dir, "fonte-upstream.git");
    cmd(dir, "clone", "--bare", dir, source);
    cmd(source, "tag", "v1.137.0", target);
    cmd(dir, "tag", "v1.137.0", "HEAD");
    const localTag = cmd(dir, "rev-parse", "refs/tags/v1.137.0");
    assert.notEqual(localTag, target);
    cmd(dir, "config", `url.file://${source}.insteadOf`, "https://github.com/melgarafael/DeskcommCRM.git");
    cmd(dir, "config", "--add", "remote.upstream.fetch", "+refs/tags/*:refs/tags/*");
    cmd(dir, "update-ref", "-d", "refs/elus-upstream/tags/v1.137.0");

    // SHA pinado é pré-condição: recusar antes de qualquer fetch ou alteração de refs.
    const refsBefore = cmd(dir, "for-each-ref", "--format=%(refname) %(objectname)");
    for (const args of [[], ["--expected-sha", "invalido"]]) {
      const missing = run(dir, ["fetch-ref", "--release", "v1.137.0", ...args]);
      assert.equal(missing.status, 3, missing.stderr);
      assert.equal(JSON.parse(missing.stderr).reason, "sha_esperado_divergente");
      assert.equal(cmd(dir, "for-each-ref", "--format=%(refname) %(objectname)"), refsBefore);
    }

    const fetched = run(dir, ["fetch-ref", "--release", "v1.137.0", "--expected-sha", target]);
    assert.equal(fetched.status, 0, fetched.stderr);
    assert.equal(cmd(dir, "rev-parse", "refs/tags/v1.137.0"), localTag);
    assert.equal(cmd(dir, "rev-parse", "refs/elus-upstream/tags/v1.137.0^{commit}"), target);

    const before = cmd(dir, "rev-parse", "refs/elus-upstream/tags/v1.137.0");
    const rejected = run(dir, ["fetch-ref", "--release", "v1.137.0", "--expected-sha", "0".repeat(40)]);
    assert.equal(rejected.status, 3);
    assert.equal(JSON.parse(rejected.stderr).reason, "sha_esperado_divergente");
    assert.equal(cmd(dir, "rev-parse", "refs/tags/v1.137.0"), localTag);
    assert.equal(cmd(dir, "rev-parse", "refs/elus-upstream/tags/v1.137.0"), before);
  });
});

test("url oficial primeira segue válida quando há espelho secundário", () => {
  withFixture(() => fixture({
    forkFiles: { "elus.txt": "x\n" },
    targetFiles: { "upstream.txt": "y\n" },
  }), (dir) => {
    cmd(dir, "config", "--add", "remote.upstream.url", "https://github.com/espelho/DeskcommCRM.git");
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
  });
});

test("lista de URLs ambígua entre versões do Git falha fechado", () => {
  withFixture(() => fixture({
    forkFiles: { "elus.txt": "x\n" },
    targetFiles: { "upstream.txt": "y\n" },
  }), (dir) => {
    cmd(dir, "config", "--unset-all", "remote.upstream.url");
    cmd(dir, "config", "--add", "remote.upstream.url", "https://github.com/outro/DeskcommCRM.git");
    cmd(dir, "config", "--add", "remote.upstream.url", "");
    cmd(dir, "config", "--add", "remote.upstream.url", "https://github.com/melgarafael/DeskcommCRM.git");
    const result = run(dir);
    assert.equal(result.status, 3);
    assert.equal(JSON.parse(result.stderr).reason, "upstream_divergente");
  });
});

test("reset de URL sem mudar o repositório efetivo continua válido", () => {
  withFixture(() => fixture({
    forkFiles: { "elus.txt": "x\n" },
    targetFiles: { "upstream.txt": "y\n" },
  }), (dir) => {
    cmd(dir, "config", "--add", "remote.upstream.url", "");
    cmd(dir, "config", "--add", "remote.upstream.url", "https://github.com/melgarafael/DeskcommCRM.git");
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
  });
});
