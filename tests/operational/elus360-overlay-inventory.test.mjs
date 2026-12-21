import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, "scripts/elus360-overlay-inventory.mjs");
const REAL_CONFIG = join(ROOT, "config");

function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "elus-overlay-inventory-"));
  mkdirSync(join(dir, "config"), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, "config", name), JSON.stringify(body, null, 2));
  }
  return dir;
}

function run(dir, ...args) {
  try {
    return { status: 0, stdout: execFileSync("node", [SCRIPT, "--config-dir", join(dir, "config"), ...args], { encoding: "utf8", stdio: "pipe" }) };
  } catch (error) {
    return { status: error.status, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

function release(paths) {
  return {
    schema_version: 1,
    target_sha: "0".repeat(40),
    resolutions: paths.map(([path, strategy]) => ({ path, strategy })),
  };
}

test("diagnóstico g02 fica fora da recorrência por padrão", () => {
  const dir = fixture({
    "elus360-v1.0.0-resolutions.json": release([
      ["supabase/baseline.sql", "baseline_forward"],
      ["app/api/v1/ai/providers/route.ts", "rpc_elus"],
    ]),
    "elus360-v1.1.0-resolutions.json": release([
      ["supabase/baseline.sql", "baseline_forward"],
      ["app/api/v1/ai/providers/route.ts", "rpc_elus"],
    ]),
    // O diagnóstico toca um caminho que nenhuma release tocou.
    "elus360-g02-resolutions.json": release([["so/no/g02.ts", "exact_edits"]]),
  });
  try {
    const result = run(dir, "--json");
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.includes_diagnostics, false);
    assert.equal(data.totals.release_manifests, 2);
    assert.equal(data.totals.paths, 2);
    assert.equal(data.totals.recurring_paths, 2);
    assert.equal(data.paths.find((p) => p.path === "so/no/g02.ts"), undefined);
    assert.equal(data.manifests.diagnostics[0].name, "g02");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--include-diagnostic reproduz a contagem inflada, para auditoria", () => {
  const dir = fixture({
    "elus360-v1.0.0-resolutions.json": release([["supabase/baseline.sql", "baseline_forward"]]),
    "elus360-g02-resolutions.json": release([["supabase/baseline.sql", "baseline_forward"]]),
  });
  try {
    const result = run(dir, "--json", "--include-diagnostic");
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.includes_diagnostics, true);
    const baseline = data.paths.find((p) => p.path === "supabase/baseline.sql");
    assert.equal(baseline.release_count, 2);
    assert.deepEqual(baseline.releases.sort(), ["g02", "v1.0.0"]);
    // O total de manifestos de release não conta o diagnóstico, mesmo incluído.
    assert.equal(data.totals.release_manifests, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ordena por releases, depois entradas, e conta entrada repetida no mesmo manifesto", () => {
  const dir = fixture({
    "elus360-v1.0.0-resolutions.json": release([
      ["b.ts", "exact_edits"],
      ["b.ts", "exact_edits"],
      ["a.ts", "exact_edits"],
    ]),
  });
  try {
    const result = run(dir, "--json");
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    const b = data.paths.find((p) => p.path === "b.ts");
    assert.equal(b.release_count, 1);
    assert.equal(b.entry_count, 2);
    assert.deepEqual(data.paths.map((p) => p.path), ["b.ts", "a.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manifesto inválido sai 3 sem inventar contagem", () => {
  const dir = fixture({
    "elus360-v1.0.0-resolutions.json": { schema_version: 1, resolutions: [{ strategy: "x" }] },
  });
  try {
    const result = run(dir, "--json");
    assert.equal(result.status, 3);
    assert.match(result.stderr, /ELUS_INVENTORY_NO_GO/);
    assert.match(result.stderr, /path_invalido/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markdown deixa claro que o diagnóstico está fora", () => {
  const dir = fixture({
    "elus360-v1.0.0-resolutions.json": release([["a.ts", "exact_edits"]]),
  });
  try {
    const result = run(dir, "--markdown");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /inventário do overlay/);
    assert.match(result.stdout, /g02.*fora da contagem/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manifestos reais do repositório: baseline é estrutural e há recorrência real", () => {
  const result = execFileSync("node", [SCRIPT, "--config-dir", REAL_CONFIG, "--json"], { encoding: "utf8" });
  const data = JSON.parse(result);
  const baseline = data.paths.find((p) => p.path === "supabase/baseline.sql");
  assert.ok(baseline, "baseline.sql deve aparecer");
  assert.ok(baseline.release_count >= 6, `baseline apareceu em ${baseline.release_count} releases`);
  assert.ok(data.totals.release_manifests >= 6);
  assert.ok(data.totals.paths >= 20);
  // O diagnóstico não pode entrar na recorrência real.
  assert.equal(data.paths.some((p) => p.releases.includes("g02")), false);
});
