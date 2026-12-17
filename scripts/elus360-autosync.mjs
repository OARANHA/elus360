#!/usr/bin/env node
/**
 * ELUS360 AutoSync: somente detecta uma release oficial estável.
 * Não escreve no repositório, não dispara PR, CI, merge ou deploy.
 * O workflow utiliza o resultado para preparar uma candidata governada.
 */
import { execFileSync } from "node:child_process";

const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const SHA = /^[0-9a-f]{40}$/;
const OFFICIAL = "melgarafael/DeskcommCRM";

export function semver(tag) {
  const match = TAG.exec(tag ?? "");
  return match ? match.slice(1).map(BigInt) : null;
}

export function newer(candidate, current) {
  const a = semver(candidate);
  const b = semver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function chooseRelease(releases, current, forced = "") {
  if (!Array.isArray(releases) || !semver(current)) throw new Error("invalid_release_state");
  const candidates = releases
    .filter((release) => release && release.draft === false && release.prerelease === false)
    .filter((release) => semver(release.tagName ?? release.tag_name))
    .filter((release) => newer(release.tagName ?? release.tag_name, current))
    .sort((a, b) => {
      const av = semver(a.tagName ?? a.tag_name);
      const bv = semver(b.tagName ?? b.tag_name);
      for (let i = 0; i < 3; i++) {
        if (av[i] !== bv[i]) return av[i] > bv[i] ? -1 : 1;
      }
      return 0;
    });
  if (forced) return candidates.find((r) => (r.tagName ?? r.tag_name) === forced) ?? null;
  return candidates[0] ?? null;
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }).trim();
}

function main() {
  const current = process.env.ELUS_INTEGRATED_RELEASE;
  const forced = process.env.ELUS_TARGET_RELEASE ?? "";
  if (!semver(current) || (forced && !semver(forced))) throw new Error("invalid_release_state");
  const json = gh(["api", "repos/" + OFFICIAL + "/releases", "--paginate", "--jq", ".[] | {tagName: .tag_name, draft, prerelease}"]);
  const releases = json.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const selected = chooseRelease(releases, current, forced);
  if (!selected) {
    process.stdout.write(JSON.stringify({ status: "up_to_date", integrated: current }) + "\n");
    return;
  }
  const tag = selected.tagName;
  const tagJson = JSON.parse(gh(["api", "repos/" + OFFICIAL + "/git/ref/tags/" + tag]));
  const refObject = tagJson.object;
  if (!refObject || typeof refObject.sha !== "string" || !SHA.test(refObject.sha)) throw new Error("invalid_official_ref");
  // Annotated release tags point to a tag object; lightweight tags point to commits.
  let sha = refObject.sha;
  if (refObject.type === "tag") {
    const tagObj = JSON.parse(gh(["api", "repos/" + OFFICIAL + "/git/tags/" + sha]));
    if (tagObj.object?.type !== "commit" || !SHA.test(tagObj.object?.sha)) throw new Error("invalid_annotated_tag");
    sha = tagObj.object.sha;
  } else if (refObject.type !== "commit") {
    throw new Error("invalid_official_ref");
  }
  process.stdout.write(JSON.stringify({ status: "candidate", release: tag, sha }) + "\n");
}

if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  try { main(); } catch (error) {
    process.stderr.write(JSON.stringify({ status: "blocked", reason: error instanceof Error ? error.message : "unknown" }) + "\n");
    process.exitCode = 3;
  }
}
