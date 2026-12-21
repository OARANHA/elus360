#!/usr/bin/env node
/**
 * Inventário reproduzível do overlay ELUS.
 *
 * Lê os manifestos `config/elus360-*-resolutions.json` e responde uma pergunta
 * só: em QUANTAS RELEASES DISTINTAS cada caminho exigiu resolução.
 *
 * A distinção importa. `config/elus360-g02-resolutions.json` é um diagnóstico
 * único, não uma release. Somá-lo à contagem faz um caminho tocado uma vez
 * parecer recorrente, e foi exatamente esse erro que inflou a primeira versão
 * do inventário. Por isso o diagnóstico fica separado por padrão.
 *
 * Não escreve no repositório, não lê o Git e não classifica conflito: só conta
 * o que os manifestos já registram.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST = /^elus360-(v[0-9.]+|g02)-resolutions\.json$/;
const RELEASE = /^elus360-(v[0-9.]+)-resolutions\.json$/;

function fail(reason) {
  const error = new Error(reason);
  error.code = "MANIFEST_INVALID";
  throw error;
}

function assertManifest(value, file) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`manifesto_invalido:${file}`);
  if (value.schema_version !== 1) fail(`schema_version_invalido:${file}`);
  if (!Array.isArray(value.resolutions)) fail(`resolutions_ausente:${file}`);
  for (const entry of value.resolutions) {
    if (!entry || typeof entry !== "object") fail(`resolucao_invalida:${file}`);
    if (typeof entry.path !== "string" || entry.path.trim() === "") fail(`path_invalido:${file}`);
    if (typeof entry.strategy !== "string" || entry.strategy.trim() === "") fail(`strategy_invalida:${file}`);
  }
  return value;
}

/** Lê os manifestos de um diretório `config/` e separa release de diagnóstico. */
export function loadManifests(configDir, { includeDiagnostic = false } = {}) {
  const files = readdirSync(configDir)
    .filter((name) => MANIFEST.test(name))
    .sort();
  const releases = [];
  const diagnostics = [];
  for (const file of files) {
    const raw = JSON.parse(readFileSync(join(configDir, file), "utf8"));
    const manifest = assertManifest(raw, file);
    const record = {
      name: basename(file, "-resolutions.json").replace("elus360-", ""),
      file,
      target_sha: typeof manifest.target_sha === "string" ? manifest.target_sha : null,
      resolutions: manifest.resolutions.map((entry) => ({
        path: entry.path,
        strategy: entry.strategy,
      })),
    };
    if (RELEASE.test(file)) releases.push(record);
    else diagnostics.push(record);
  }
  if (includeDiagnostic) releases.push(...diagnostics);
  return { releases, diagnostics, includeDiagnostic };
}

function rank(releases) {
  const byPath = new Map();
  for (const manifest of releases) {
    const seen = new Set();
    for (const { path, strategy } of manifest.resolutions) {
      const record = byPath.get(path) ?? {
        path,
        release_count: 0,
        entry_count: 0,
        releases: [],
        strategies: [],
      };
      record.entry_count += 1;
      if (!record.strategies.includes(strategy)) record.strategies.push(strategy);
      if (!seen.has(path)) {
        seen.add(path);
        record.release_count += 1;
        record.releases.push(manifest.name);
      }
      byPath.set(path, record);
    }
  }
  return [...byPath.values()].sort(
    (a, b) =>
      b.release_count - a.release_count ||
      b.entry_count - a.entry_count ||
      a.path.localeCompare(b.path),
  );
}

/** Monta o inventário; puro em relação a disco. */
export function inventory(loaded) {
  const paths = rank(loaded.releases);
  const releaseResolutions = loaded.releases.reduce((total, m) => total + m.resolutions.length, 0);
  const diagnosticResolutions = loaded.diagnostics.reduce((total, m) => total + m.resolutions.length, 0);
  return {
    schema_version: 1,
    tool: "elus360-overlay-inventory",
    includes_diagnostics: loaded.includeDiagnostic,
    manifests: {
      releases: loaded.releases.map((m) => ({
        name: m.name,
        target_sha: m.target_sha,
        resolutions: m.resolutions.length,
      })),
      diagnostics: loaded.diagnostics.map((m) => ({
        name: m.name,
        resolutions: m.resolutions.length,
      })),
    },
    totals: {
      release_manifests: loaded.releases.filter((m) => RELEASE.test(m.file)).length,
      release_resolutions: releaseResolutions,
      diagnostic_resolutions: diagnosticResolutions,
      paths: paths.length,
      recurring_paths: paths.filter((p) => p.release_count >= 2).length,
      baseline_structural: paths.some((p) => p.path === "supabase/baseline.sql" && p.release_count >= 2),
    },
    paths,
  };
}

/** Relatório de uma tela, para `$GITHUB_STEP_SUMMARY` ou terminal. */
export function renderMarkdown(result) {
  const top = result.paths.slice(0, 12);
  const lines = [
    "## ELUS360 — inventário do overlay",
    "",
    `Manifestos de release: ${result.totals.release_manifests} · resoluções: ${result.totals.release_resolutions} · caminhos: ${result.totals.paths} · recorrentes (2+ releases): ${result.totals.recurring_paths}`,
    "",
    "| Caminho | Releases | Entradas | Estratégias |",
    "|---|---:|---:|---|",
    ...top.map(
      (p) =>
        `| \`${p.path}\` | ${p.release_count} | ${p.entry_count} | ${p.strategies.join(", ")} |`,
    ),
    "",
    result.includes_diagnostics
      ? "> Inclui o diagnóstico `g02`; esta contagem NÃO serve para priorizar recorrência."
      : "> O diagnóstico `g02` está fora da contagem, de propósito.",
  ];
  if (result.paths.length > top.length) {
    lines.push("", `_Mais ${result.paths.length - top.length} caminho(s) omitido(s) da tabela._`);
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const options = { configDir: null, json: false, markdown: false, includeDiagnostic: false, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--markdown") options.markdown = true;
    else if (arg === "--include-diagnostic") options.includeDiagnostic = true;
    else if (arg === "--config-dir") options.configDir = argv[++i] ?? null;
    else if (arg === "--out") options.out = argv[++i] ?? null;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`argumento_invalido:${arg}`);
  }
  return options;
}

function usage() {
  return [
    "Uso:",
    "  node scripts/elus360-overlay-inventory.mjs [--json] [--markdown] [--include-diagnostic]",
    "       [--config-dir <dir>] [--out <arquivo>]",
    "",
    "Sem --json/--markdown imprime JSON. O diagnóstico g02 fica fora da contagem",
    "de recorrência; --include-diagnostic reproduz a contagem inflada para auditoria.",
  ].join("\n");
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(usage() + "\n");
    return 0;
  }
  const configDir = options.configDir
    ? resolve(options.configDir)
    : join(fileURLToPath(new URL("..", import.meta.url)), "config");
  const loaded = loadManifests(configDir, { includeDiagnostic: options.includeDiagnostic });
  const result = inventory(loaded);
  const text = options.markdown ? renderMarkdown(result) + "\n" : JSON.stringify(result, null, 2) + "\n";
  if (options.out) writeFileSync(resolve(options.out), text);
  else process.stdout.write(text);
  return 0;
}

if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`ELUS_INVENTORY_NO_GO: ${error instanceof Error ? error.message : "erro"}\n`);
    process.exitCode = 3;
  }
}
