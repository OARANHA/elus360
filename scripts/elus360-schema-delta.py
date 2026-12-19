#!/usr/bin/env python3
"""Plan a hosted ELUS360 release delta, offline; never connects to a database.

The baseline remains canonical for self-host. This candidate is not proof of
semantic parity; require isolated rehearsal and operator approval of its digest.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TAG = re.compile(r"v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")
MIGRATION = re.compile(r"supabase/migrations/[0-9]{14}_([0-9]{4})_[A-Za-z0-9_-]+\.sql")
BASELINE = "supabase/baseline.sql"


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=ROOT, stderr=subprocess.DEVNULL)


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def plan(source: str, target: str) -> dict:
    if not TAG.fullmatch(source) or not TAG.fullmatch(target):
        raise ValueError("tags numericas exigidas")
    if tuple(map(int, source[1:].split("."))) >= tuple(map(int, target[1:].split("."))):
        raise ValueError("release de origem deve preceder a de destino")
    old = git("rev-parse", "--verify", f"refs/tags/{source}^{{commit}}").decode().strip()
    new = git("rev-parse", "--verify", f"refs/tags/{target}^{{commit}}").decode().strip()
    git("merge-base", "--is-ancestor", old, new)
    if git("rev-parse", "HEAD").decode().strip() != new:
        raise ValueError("checkout nao corresponde ao destino")
    changes = git("diff", "--name-status", "--no-renames", "-z", old, new, "--", "supabase/").decode().split("\0")
    entries = list(zip(changes[:-1:2], changes[1:-1:2]))
    old_base = digest(git("show", f"{old}:{BASELINE}"))
    new_base = digest(git("show", f"{new}:{BASELINE}"))
    migrations = []
    for status, path in entries:
        if path == BASELINE and status == "M":
            continue
        match = MIGRATION.fullmatch(path)
        if status != "A" or not match:
            raise ValueError("mudanca SQL/config nao incremental; exige reconciliacao revisada: " + path)
        data = git("show", f"{new}:{path}")
        if not data or (ROOT / path).is_symlink() or (ROOT / path).read_bytes() != data:
            raise ValueError("migration local diverge do commit: " + path)
        migrations.append({"path": path, "number": int(match[1]), "sha256": digest(data)})
    migrations.sort(key=lambda m: m["path"])
    if len({m["number"] for m in migrations}) != len(migrations):
        raise ValueError("numero de migration duplicado")
    if bool(migrations) != (old_base != new_base):
        raise ValueError("mudanca de baseline sem migrations correspondentes ou vice-versa")
    return {"source": source, "source_sha": old, "target": target, "target_sha": new,
            "source_baseline_sha256": old_base, "target_baseline_sha256": new_base,
            "migrations": migrations}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True)
    parser.add_argument("--target", required=True)
    parser.add_argument("--approved-sha256")
    parser.add_argument("--paths", action="store_true")
    args = parser.parse_args()
    try:
        result = plan(args.source, args.target)
        canonical = json.dumps(result, sort_keys=True, separators=(",", ":")).encode()
        fingerprint = digest(canonical)
        if args.approved_sha256 is not None and args.approved_sha256 != fingerprint:
            raise ValueError("hash do plano aprovado diverge")
        if args.paths:
            if not args.approved_sha256:
                raise ValueError("lista executavel exige hash aprovado")
            for migration in result["migrations"]:
                print(migration["path"])
        else:
            print(json.dumps({**result, "plan_sha256": fingerprint,
                              "status": "CANDIDATE_ONLY_REHEARSAL_REQUIRED" if result["migrations"] else "NO_SQL_DELTA"},
                             indent=2, sort_keys=True))
        return 0
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        print("ELUS_DELTA_NO_GO: " + str(exc), file=sys.stderr)
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
