#!/usr/bin/env python3
"""G02: resolve only reviewed, blob-pinned conflict stages in an ephemeral merge.
No commit, push, DDL, build, or execution of merged product code.
"""
import argparse
import json
import re
import runpy
import subprocess
import tempfile
from pathlib import Path

SHA = re.compile(r"[0-9a-f]{40}")
PATHS = {".env.example","CLAUDE.md","docs/SETUP.md","tests/unit/waha-engine-config.test.ts","lib/ai/par-provedor-modelo.ts","lib/agent-engine/edge/llm/capabilities.ts","tests/e2e/meta-lead-submitted-causal.spec.ts","app/(public)/login/page.tsx","components/inbox/InboxFilters.tsx","lib/i18n/dicionario.ts","app/app/ai/agents/[id]/_actions.ts","docker-compose.local.yml","docker-compose.yml","docker-compose.prod.yml","supabase/baseline.sql", ".github/workflows/ci.yml", ".github/workflows/e2e.yml", "app/api/v1/ai/agents/route.ts", "app/app/ai/agents/[id]/_components/AgentForm.tsx", "app/app/ai/agents/[id]/_components/AgentTabs.tsx", "app/app/ai/agents/[id]/_components/VozDoAgente.tsx", "lib/ai/runtime/agent.ts", "hostgator-setup-kit/README.md", "tests/shell/arquitetura-kit.test.sh", "tests/shell/atualizacao-plataforma-preflight.test.sh", "tests/shell/guarda-arm-nao-mata-a-recuperacao.test.sh", "hostgator-setup-kit/_common.sh", "hostgator-setup-kit/update.sh", "tests/shell/atualizacao-preflight-e-rollback.test.sh", "tests/shell/vigia-da-volta-pos-atualizacao.test.sh"}
UPSTREAM_PATHS = {"lib/ai/agents/edicao.ts"}
AUTO_MERGED_PATHS = {"tests/unit/executor-proprio-so-roda-o-que-e-nosso.test.ts"}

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
    if strategy == "ours":
        if edits is not None:
            raise ValueError("unexpected edits for ours")
        return ours
    if strategy == "ours_edits":
        return resolve("exact_edits", "", ours, edits)
    if strategy == "compose_prod":
        # Carry forward the already-validated image defaults from the pinned
        # ELUS compose blob; the manifest must not become another namespace source.
        for variable in ("APP_IMAGE", "WORKER_IMAGE", "SCHEDULER_IMAGE", "VOICE_AGENT_IMAGE"):
            pattern = r"^    image: \$\{" + variable + r":-[^}\n]+\}$"
            old_lines = re.findall(pattern, ours, re.M)
            new_lines = re.findall(pattern, upstream, re.M)
            if len(old_lines) != 1 or len(new_lines) != 1:
                raise ValueError("unexpected image default: " + variable)
            upstream = once(upstream, new_lines[0], old_lines[0])
        return resolve("exact_edits", ours, upstream, edits)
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

def baseline_forward(entry, stages):
    # Reuse the previously proven composer, never fetch or run its CLI.
    legacy = runpy.run_path(str(Path(__file__).resolve().with_name("elus360-v1108-sql-reconcile.py")))
    pins = entry.get("migrations")
    if not isinstance(pins, list) or [p[0] for p in pins] != legacy["MIGRATIONS"]:
        raise ValueError("unexpected baseline migration chain")
    custom = []
    for path, blob in pins:
        if not SHA.fullmatch(blob) or oid("rev-parse", ":" + path) != blob:
            raise ValueError("migration stage0 blob mismatch: " + path)
        data = git("cat-file", "blob", blob)
        if re.search(rb"^[ \t]*create[ \t]+(?:unlogged[ \t]+)?table\s", data, re.I | re.M):
            raise ValueError("new relation requires ownership review")
        custom.append(data)
    old = git("cat-file", "blob", stages[1][1])
    ours = git("cat-file", "blob", stages[2][1])
    upstream = git("cat-file", "blob", stages[3][1])
    if legacy["reconcile"](old, custom) != ours:
        raise ValueError("previous baseline not reproduced byte-exactly")
    def sweep(sql):
        begin = sql.index(legacy["ACL_BEGIN"])
        end = sql.index(legacy["ACL_END"], begin)
        return sql[begin:end]
    if sweep(old) != sweep(upstream):
        raise ValueError("upstream ACL sweep changed")
    # The ELUS molde migration redefines these functions. Refuse silent
    # replacement of any newer upstream implementation.
    for name in (b"fn_llm_do_molde_de_ia", b"fn_molde_de_ia_na_org_nova", b"fn_seed_org_llm_defaults"):
        pattern = rb"^create or replace function public\." + name + rb"\(.*?^\$\$;"
        a, b = re.findall(pattern, old, re.M | re.S), re.findall(pattern, upstream, re.M | re.S)
        if len(a) != 1 or a != b:
            raise ValueError("upstream molde definition changed: " + name.decode())
    result = legacy["reconcile"](upstream, custom)
    legacy["verify_security"](result)
    for required in (
        b"do $f$ begin perform public.fn_normalizar_posse_do_public(); end $f$;",
        b"check (voz_quando in ('nunca', 'espelhar', 'sempre', 'quando_pede', 'agente_decide'))",
    ):
        if required not in result:
            raise ValueError("missing upstream SQL contract")
    return result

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
        expected_modes = x["modes"]
        if [stages[i][0] for i in (1, 2, 3)] != expected_modes or any(mode not in ("100644", "100755") for mode in expected_modes):
            raise ValueError("unexpected file mode: " + path)
        # Preserve the reviewed fork mode; _common.sh is sourced, update.sh executable.
        selected_mode = expected_modes[1]
        if x["strategy"] == "baseline_forward":
            if path != "supabase/baseline.sql":
                raise ValueError("baseline strategy out of scope")
            result = baseline_forward(x, stages)
        else:
            ours, upstream = (git("cat-file", "blob", stages[i][1]).decode("utf-8") for i in (2, 3))
            result = resolve(x["strategy"], ours, upstream, x.get("edits")).encode("utf-8")
        if re.search(rb"^(<<<<<<< |=======\r?$|>>>>>>> )", result, re.M):
            raise ValueError("conflict markers remain: " + path)
        prepared.append((x, selected_mode, result))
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
    # A clean textual merge can still encode a contradictory ELUS contract.
    # Prove the stage0 from all three pinned inputs; never overwrite an
    # unrelated adaptation or silently accept a different Git merge result.
    auto_prepared = []
    auto = c.get("auto_merged_edits", [])
    if len(auto) != len(AUTO_MERGED_PATHS) or {x["path"] for x in auto} != AUTO_MERGED_PATHS:
        raise ValueError("unexpected auto-merged scope")
    for x in auto:
        path = x["path"]
        if path in before or path in PATHS or path in UPSTREAM_PATHS:
            raise ValueError("not an independent auto-merged path: " + path)
        pins = x["stages"]
        refs = (c["merge_base"], c["base_head"], c["target_sha"])
        if len(pins) != 3 or not all(SHA.fullmatch(p) for p in pins):
            raise ValueError("invalid auto-merged pins")
        if [oid("rev-parse", ref + ":" + path) for ref in refs] != pins:
            raise ValueError("auto-merged input pin mismatch: " + path)
        old, ours, upstream = (git("cat-file", "blob", p) for p in pins)
        original_blob = oid("rev-parse", ":" + path)
        if oid("ls-files", "-s", "--", path) != "100644 " + original_blob + " 0\t" + path:
            raise ValueError("unexpected auto-merged file mode: " + path)
        with tempfile.TemporaryDirectory() as td:
            files = [Path(td) / n for n in ("ours", "base", "upstream")]
            for file, data in zip(files, (ours, old, upstream)):
                file.write_bytes(data)
            merged = subprocess.run(["git", "merge-file", "-p", *map(str, files)], capture_output=True, check=True).stdout
        if merged != git("cat-file", "blob", original_blob):
            raise ValueError("auto-merged stage0 differs from pinned merge: " + path)
        result = resolve(x["strategy"], ours.decode("utf-8"), upstream.decode("utf-8"), x.get("edits")).encode("utf-8")
        if re.search(rb"^(<<<<<<< |=======\r?$|>>>>>>> )", result, re.M):
            raise ValueError("conflict markers remain: " + path)
        auto_prepared.append((x, original_blob, result))
    # Validate the entire reviewed batch before mutating even the disposable index.
    report = []
    root = Path(oid("rev-parse", "--show-toplevel"))
    for x, selected_mode, result in prepared:
        path = root / x["path"]
        if path.is_symlink() or not path.is_file():
            raise ValueError("unsafe worktree path")
        path.write_bytes(result)
        git("add", "--", x["path"])
        blob = oid("rev-parse", ":" + x["path"])
        if blob != oid("hash-object", "--", x["path"]):
            raise ValueError("staged blob mismatch")
        git("update-index", "--chmod=" + ("+x" if selected_mode == "100755" else "-x"), "--", x["path"])
        if oid("ls-files", "-s", "--", x["path"]) != selected_mode + " " + blob + " 0\t" + x["path"]:
            raise ValueError("staged mode mismatch: " + x["path"])
        report.append({**x, "resolved_blob": blob, "resolved_mode": selected_mode})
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
    auto_adapted = []
    for x, original_blob, result in auto_prepared:
        path = root / x["path"]
        if path.is_symlink() or not path.is_file():
            raise ValueError("unsafe auto-merged path")
        path.write_bytes(result)
        git("add", "--", x["path"])
        blob = oid("rev-parse", ":" + x["path"])
        if blob != oid("hash-object", "--", x["path"]):
            raise ValueError("staged blob mismatch")
        auto_adapted.append({"path": x["path"], "source_blobs": x["stages"], "original_blob": original_blob, "resolved_blob": blob})
    after = unmerged()
    expected = {p: s for p, s in before.items() if p not in PATHS}
    if after != expected:
        raise ValueError("unreviewed conflicts changed")
    result = {"status": "PARTIAL_MERGE_NOT_HOMOLOGATED" if after else "TEXTUAL_CLEAN_NOT_HOMOLOGATED", "base": c["base_head"],
              "target": c["target_sha"], "initial_conflicts": len(before),
              "resolved": report, "upstream_adapted": adapted, "remaining_conflicts": len(after),
              "auto_merged_adapted": auto_adapted, "remaining_stages": after}
    args.report.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in result.items() if k != "remaining_stages"}, indent=2, ensure_ascii=False))

if __name__ == "__main__":
    main()
