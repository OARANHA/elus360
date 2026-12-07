#!/usr/bin/env python3
"""G02: resolve only reviewed, blob-pinned conflict stages in an ephemeral merge.
No commit, push, DDL, build, or execution of merged product code.
"""
import argparse
import json
import re
import subprocess
from pathlib import Path

SHA = re.compile(r"[0-9a-f]{40}")
PATHS = {".env.example","CLAUDE.md","docs/SETUP.md","tests/unit/waha-engine-config.test.ts","lib/ai/par-provedor-modelo.ts","lib/agent-engine/edge/llm/capabilities.ts","tests/e2e/meta-lead-submitted-causal.spec.ts","app/(public)/login/page.tsx","components/inbox/InboxFilters.tsx","lib/i18n/dicionario.ts","app/app/ai/agents/[id]/_actions.ts"}
UPSTREAM_PATHS = {"lib/ai/agents/edicao.ts"}

def git(*args):
    return subprocess.check_output(["git", *args])

def oid(*args):
    return git(*args).decode().strip()

def unmerged():
    rows = {}
    for entry in git("ls-files", "-u", "-z").split(b"\0"):
        if not entry:
            continue
        meta, path = entry.split(b"\t", 1)
        mode, sha, stage = meta.decode().split()
        rows.setdefault(path.decode(), {})[int(stage)] = (mode, sha)
    return rows

def once(s, anchor, replacement):
    if s.count(anchor) != 1:
        raise ValueError("anchor mismatch")
    return s.replace(anchor, replacement, 1)

def resolve(strategy, ours, upstream, edits=None):
    if strategy == "exact_edits":
        if not isinstance(edits, list) or not edits:
            raise ValueError("missing reviewed edits")
        result = upstream
        for pair in edits:
            if not isinstance(pair, list) or len(pair) != 2 or not all(isinstance(v, str) for v in pair) or not pair[0]:
                raise ValueError("invalid reviewed edit")
            result = once(result, pair[0], pair[1])
        return result
    if edits is not None:
        raise ValueError("unexpected edits for strategy")
    if strategy == "upstream":
        return upstream
    if strategy == "env_elus":
        start = "# ELUS360: chave de plataforma opcional. Nunca registre uma chave real neste arquivo.\n"
        block = start + "CHUTES_API_KEY=\n# ELUS360: habilitar chutes somente após catálogo e governança validados.\nELUS_DEFAULT_AI_PROVIDER=\n"
        if ours.count(block) != 1 or "CHUTES_API_KEY=" in upstream or "ELUS_DEFAULT_AI_PROVIDER=" in upstream:
            raise ValueError("unexpected ELUS environment block")
        return once(upstream, "OPENROUTER_API_KEY=\n", "OPENROUTER_API_KEY=\n" + block)
    if strategy == "claude_elus":
        marker = "## ELUS360 — skills de operação e engenharia"
        if ours.count(marker) != 1 or marker in upstream:
            raise ValueError("unexpected ELUS doctrine block")
        block = ours[ours.index(marker):]
        block = once(block, "A release v1.108.0 não autoriza instalação, deploy nem alteração de banco.",
                     "A integração de uma release upstream não autoriza instalação, deploy nem alteração de banco.")
        return upstream.rstrip("\n") + "\n\n" + block
    raise ValueError("unknown strategy")

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    c = json.loads(args.manifest.read_text(encoding="utf-8"))
    if c["schema_version"] != 1 or not all(SHA.fullmatch(c[k]) for k in ("base_head", "target_sha", "merge_base")):
        raise ValueError("invalid pins")
    if oid("rev-parse", "HEAD") != c["base_head"] or oid("rev-parse", "MERGE_HEAD") != c["target_sha"]:
        raise ValueError("wrong merge identity")
    if oid("merge-base", c["base_head"], c["target_sha"]) != c["merge_base"]:
        raise ValueError("wrong merge base")
    before = unmerged()
    entries = c["resolutions"]
    if len(entries) != len(PATHS) or {x["path"] for x in entries} != PATHS:
        raise ValueError("unexpected resolution scope")
    prepared = []
    for x in entries:
        path = x["path"]
        stages = before.get(path, {})
        if set(stages) != {1, 2, 3} or [stages[i][1] for i in (1, 2, 3)] != x["stages"]:
            raise ValueError("stage pin mismatch: " + path)
        if len({stages[i][0] for i in (1, 2, 3)}) != 1 or stages[3][0] != "100644":
            raise ValueError("unexpected file mode: " + path)
        ours, upstream = (git("cat-file", "blob", stages[i][1]).decode("utf-8") for i in (2, 3))
        result = resolve(x["strategy"], ours, upstream, x.get("edits")).encode("utf-8")
        if re.search(rb"^(<<<<<<< |=======\r?$|>>>>>>> )", result, re.M):
            raise ValueError("conflict markers remain: " + path)
        prepared.append((x, result))
    upstream_prepared = []
    extra = c.get("upstream_edits", [])
    if len(extra) != len(UPSTREAM_PATHS) or {x["path"] for x in extra} != UPSTREAM_PATHS:
        raise ValueError("unexpected upstream-only scope")
    for x in extra:
        path = x["path"]
        if path in before or oid("rev-parse", ":" + path) != x["blob"] or oid("rev-parse", c["target_sha"] + ":" + path) != x["blob"]:
            raise ValueError("upstream-only blob mismatch: " + path)
        if subprocess.run(["git", "cat-file", "-e", c["base_head"] + ":" + path], capture_output=True).returncode == 0:
            raise ValueError("not an upstream-only file: " + path)
        original = git("cat-file", "blob", x["blob"]).decode("utf-8")
        result = resolve(x["strategy"], "", original, x.get("edits")).encode("utf-8")
        if re.search(rb"^(<<<<<<< |=======\r?$|>>>>>>> )", result, re.M):
            raise ValueError("conflict markers remain: " + path)
        upstream_prepared.append((x, result))
    # Validate the entire reviewed batch before mutating even the disposable index.
    report = []
    root = Path(oid("rev-parse", "--show-toplevel"))
    for x, result in prepared:
        path = root / x["path"]
        if path.is_symlink() or not path.is_file():
            raise ValueError("unsafe worktree path")
        path.write_bytes(result)
        git("add", "--", x["path"])
        blob = oid("rev-parse", ":" + x["path"])
        if blob != oid("hash-object", "--", x["path"]):
            raise ValueError("staged blob mismatch")
        report.append({**x, "resolved_blob": blob})
    adapted = []
    for x, result in upstream_prepared:
        path = root / x["path"]
        if path.is_symlink() or not path.is_file():
            raise ValueError("unsafe upstream-only path")
        path.write_bytes(result)
        git("add", "--", x["path"])
        blob = oid("rev-parse", ":" + x["path"])
        if blob != oid("hash-object", "--", x["path"]):
            raise ValueError("staged blob mismatch")
        adapted.append({"path": x["path"], "original_blob": x["blob"], "resolved_blob": blob})
    after = unmerged()
    expected = {p: s for p, s in before.items() if p not in PATHS}
    if after != expected:
        raise ValueError("unreviewed conflicts changed")
    result = {"status": "PARTIAL_MERGE_NOT_HOMOLOGATED", "base": c["base_head"],
              "target": c["target_sha"], "initial_conflicts": len(before),
              "resolved": report, "upstream_adapted": adapted, "remaining_conflicts": len(after),
              "remaining_stages": after}
    args.report.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in result.items() if k != "remaining_stages"}, indent=2, ensure_ascii=False))

if __name__ == "__main__":
    main()
