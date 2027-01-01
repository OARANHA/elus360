#!/usr/bin/env python3
"""Proof of v1.108.0 official baseline + ELUS append before the final anon ACL sweep.

Pure inspection of checkout and two immutable Git objects. Never changes DB, SQL,
source refs or release. Can be run on CI after checkout of an exact PR SHA.
"""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
from pathlib import Path

TARGET_CONFIG = Path("config/elus360-upgrade-target.json")
RENAME_CONFIG = Path("config/elus360-upgrade-migration-renames.json")

OFFICIAL_TAG = 'v1.108.0'
OFFICIAL_SHA = '0b60c5abaace17922ae645399a6a6183a5f5c357'
BASELINE = Path('supabase/baseline.sql')
MIGRATIONS = [
    'supabase/migrations/20261028235959_9900_elus_ai_autonomy_guarded.sql',
    'supabase/migrations/20261106140000_9901_elus_ai_agent_create_fields.sql',
    'supabase/migrations/20261106160000_9902_elus_molde_chutes_pt409.sql',
    'supabase/migrations/20261106170000_9903_elus_agent_version_columns.sql',
]
ACL_BEGIN = b'-- ---- VARREDURA anon:'
ACL_END = '-- ---- Criador provisório sai'.encode()


def fail(message: str):
    raise SystemExit('ELUS_V1108_BASELINE_NO_GO: ' + message)


def git(*args: str) -> bytes:
    return subprocess.run(['git', *args], capture_output=True, check=True).stdout


def reconcile(official: bytes, custom: list[bytes], paths: list[str] = MIGRATIONS) -> bytes:
    begin = official.find(ACL_BEGIN)
    end = official.find(ACL_END, begin)
    if begin < 0 or end <= begin or official.count(ACL_BEGIN) != 1:
        fail('ACL sweep missing or not unique in official source')
    sweep = official[begin:end]
    if b'anon' not in sweep.lower() or b'revoke' not in sweep.lower():
        fail('ACL sweep no longer carries the security revocations')
    source = official[:begin] + official[end:]
    for path, data in zip(paths, custom, strict=True):
        if not data.startswith(b'-- manifest:'):
            fail('migration missing manifest: ' + path)
        source += ('\n-- ELUS360_FORWARD_BEGIN ' + path + '\n').encode() + data
        source += ('\n-- ELUS360_FORWARD_END ' + path + '\n').encode()
    return source + sweep


def verify_security(sql: bytes):
    pos = sql.find(ACL_BEGIN)
    if pos < 0 or sql.count(ACL_BEGIN) != 1:
        fail('final ACL sweep missing or duplicated')
    remainder = sql[pos:]
    if re.search(rb'^[ \t]*create[ \t]+(?:or[ \t]+replace[ \t]+)?function', remainder, re.I | re.M):
        fail('new function created after final ACL sweep')
    if re.search(rb'^[ \t]*grant[ \t][^;]*\bto\b[^;]*\banon\b', remainder, re.I | re.M):
        fail('anon EXECUTE privilege granted after final sweep')
    guard_symbols = (
        b'fn_guard_organizations_ai_autonomy', b'fn_elus_ai_agent_create_guarded',
        b'fn_elus_ai_version_patch_guarded', b'fn_elus_ai_version_create_guarded',
        b'fn_elus_ai_draft_save_guarded', b'fn_elus_ai_credential_write_guarded',
    )
    for symbol in guard_symbols:
        if symbol not in sql[:pos]:
            fail('missing ELUS authorization guard: ' + symbol.decode())
    if not sql.rstrip().endswith(b'grant execute on function public.fn_update_budget_consumption() to service_role;'):
        fail('ACL sweep must be the final executable block')


def migration_tree(commit: str) -> dict[str, str]:
    tree = {}
    for entry in git('ls-tree', '-r', '-z', commit, '--', 'supabase/migrations/').split(b'\0'):
        if not entry:
            continue
        meta, path = entry.decode().split('\t', 1)
        mode, kind, blob = meta.split()
        if mode != '100644' or kind != 'blob' or path in tree:
            fail('unexpected migration tree entry: ' + path)
        tree[path] = blob
    return tree



def verify_materialized_v1153(official: bytes, custom: list[bytes], committed: bytes):
    """Check official SQL plus exact ELUS forward blocks, allowing only
    the documented whitespace at the former ACL boundary.

    The materialized v1.153.0 baseline preserves the four ELUS migrations
    before the new upstream 9732-9735 SQL, rather than moving them after
    those migrations. Never reorder executable SQL to satisfy a test.
    """
    begin = official.find(ACL_BEGIN)
    end = official.find(ACL_END, begin)
    if begin < 0 or end <= begin or official.count(ACL_BEGIN) != 1:
        fail('official ACL sweep missing or duplicated')
    sweep = official[begin:end].rstrip(b'\n') + b'\n'
    if committed.count(ACL_BEGIN) != 1 or not committed.endswith(sweep):
        fail('materialized final ACL sweep differs from pinned upstream')
    source = committed[:-len(sweep)]
    original_source = source
    positions = []
    for path, data in zip(MIGRATIONS, custom, strict=True):
        block = (
            ('\n-- ELUS360_FORWARD_BEGIN ' + path + '\n').encode()
            + data
            + ('\n-- ELUS360_FORWARD_END ' + path + '\n').encode()
        )
        if source.count(block) != 1:
            fail('ELUS migration block absent, changed or duplicated: ' + path)
        positions.append(original_source.index(block))
        source = source.replace(block, b'', 1)
    # Positions in the original candidate must be ordered. The preceding
    # byte-exact block checks also reject duplicated or modified SQL.
    if positions != sorted(positions) or len(set(positions)) != len(MIGRATIONS):
        fail('unexpected ELUS forward count')
    expected = official[:begin] + official[end:]
    junction = b'\n\n' + ACL_END
    if expected.count(junction) != 1:
        fail('official ACL relocation boundary changed')
    expected = expected.replace(junction, b'\n' + ACL_END, 1)
    if source != expected:
        fail('materialized baseline differs from official SQL and four ELUS blocks')


def verify_materialized_target():
    """Verify the actual integrated HEAD, not the historical clean-base report."""
    target = json.loads(TARGET_CONFIG.read_text())
    tag, actual = target['release'], target['expected_sha']
    base, ancestor = target['base_head'], target['expected_merge_base']
    if target['schema_version'] != 1 or not re.fullmatch(r'v\d+\.\d+\.\d+', tag):
        fail('invalid upgrade target')
    if not all(re.fullmatch(r'[0-9a-f]{40}', sha) for sha in (actual, base, ancestor)):
        fail('invalid upgrade pins')
    ref = 'refs/tags/' + tag
    advertised = dict(line.split('\t')[::-1] for line in git(
        'ls-remote', '--tags', 'https://github.com/melgarafael/DeskcommCRM.git',
        ref, ref + '^{}').decode().splitlines())
    if advertised.get(ref + '^{}', advertised.get(ref)) != actual:
        fail('published upstream tag differs from target SHA')
    for commit in (actual, base):
        git('merge-base', '--is-ancestor', commit, 'HEAD')
    if git('merge-base', base, actual).decode().strip() != ancestor:
        fail('materialized ancestry differs from target')
    manifest = json.loads(Path(target.get('resolution_manifest', 'config/elus360-g02-resolutions.json')).read_text())
    if (manifest['base_head'], manifest['target_sha'], manifest['merge_base']) != (base, actual, ancestor):
        fail('resolution manifest pins do not match target')
    entries = [e for e in manifest['resolutions'] if e['path'] == str(BASELINE)]
    if len(entries) != 1 or entries[0]['strategy'] != 'baseline_forward':
        fail('baseline resolution not uniquely identified')
    pins = entries[0].get('migrations')
    if pins is None:
        # From v1.153.0 onward the concise resolution manifest records the
        # materialized baseline blob, while the existing base pins the four ELUS
        # forward migrations. Never infer a new chain from filenames on disk.
        if tag != 'v1.153.0' or not entries[0].get('result_blob'):
            fail('migration pins missing from resolution manifest')
        base_migrations = migration_tree(base)
        pins = [[path, base_migrations.get(path)] for path in MIGRATIONS]
        if any(blob is None for _, blob in pins):
            fail('ELUS forward migration absent from pinned base')
    # A nova 9904 é forward-only; as quatro anteriores continuam pinadas à base.
    # A 9905 é forward ELUS posterior ao target v1.160.0 (IA incluída sem
    # Chutes): não existe na base pinada e entra na cadeia pelo pin do manifest.
    # A partir de v1.162.1 as duas já estão materializadas na base; v1.164.0
    # herda a mesma cadeia (base = v1.162.1) e v1.166.1 herda de v1.164.0,
    # sem migration ELUS nova.
    new_forward = 'supabase/migrations/20261219060000_9904_elus_guarded_transcription_languages.sql'
    post_target_forward = 'supabase/migrations/20261220010000_9905_elus_molde_sem_chutes.sql'
    reserve_forward = 'supabase/migrations/20261223150000_9906_elus_guard_reserva_de_modelo.sql'
    paths = MIGRATIONS + ([new_forward] if tag in ('v1.159.0', 'v1.160.0', 'v1.162.1', 'v1.164.0', 'v1.166.1', 'v1.169.0', 'v1.174.0', 'v1.177.0', 'v1.180.0', 'v1.181.0', 'v1.184.0', 'v1.185.0') else []) + (
        [post_target_forward] if tag in ('v1.160.0', 'v1.162.1', 'v1.164.0', 'v1.166.1', 'v1.169.0', 'v1.174.0', 'v1.177.0', 'v1.180.0', 'v1.181.0', 'v1.184.0', 'v1.185.0') else []) + (
        [reserve_forward] if tag in ('v1.177.0', 'v1.180.0', 'v1.181.0', 'v1.184.0', 'v1.185.0') else [])
    if [p for p, _ in pins] != paths or any(
        not isinstance(blob, str) or not re.fullmatch(r'[0-9a-f]{40}', blob)
        for _, blob in pins
    ):
        fail('unexpected ELUS migration chain')
    result_blob = entries[0].get('result_blob')
    if result_blob is not None and (
        not re.fullmatch(r'[0-9a-f]{40}', result_blob) or
        git('rev-parse', f'HEAD:{BASELINE}').decode().strip() != result_blob
    ):
        fail('materialized baseline differs from resolution result pin')
    official = git('show', f'{actual}:{BASELINE}')
    if git('rev-parse', f'{actual}:{BASELINE}').decode().strip() != entries[0]['stages'][2]:
        fail('official baseline blob differs from resolution pin')
    official_tree, base_tree, current_tree = (migration_tree(c) for c in (actual, base, 'HEAD'))
    expected = dict(official_tree)
    custom = []
    for path, blob in pins:
        is_new = ((tag == 'v1.159.0' and path == new_forward) or (tag == 'v1.160.0' and path == post_target_forward)
                  or (tag == 'v1.177.0' and path == reserve_forward))
        if (path in expected or current_tree.get(path) != blob or
                (path in base_tree if is_new else base_tree.get(path) != blob)):
            fail('ELUS migration not byte-exact to its pin: ' + path)
        expected[path] = blob
        custom.append(Path(path).read_bytes())
    # A collision with an already distributed ELUS timestamp is resolved ONLY
    # by renaming a new upstream file, preserving its SQL blob and sequence.
    mapping = json.loads(RENAME_CONFIG.read_text())
    # The v1.153.0 candidate inherits the already-approved 9222 rename from
    # its integrated v1.152.0 ancestor. Do not re-rename or alter the SQL blob.
    rename_source = ancestor if tag == 'v1.153.0' else actual
    if mapping['schema_version'] != 1:
        fail('migration rename manifest schema mismatch')
    if tag in ('v1.159.0', 'v1.160.0', 'v1.162.1', 'v1.164.0', 'v1.166.1', 'v1.169.0', 'v1.174.0', 'v1.177.0', 'v1.180.0', 'v1.181.0', 'v1.184.0', 'v1.185.0'):
        # A renomeação 9222 é histórica e seu blob continua validado abaixo.
        git('merge-base', '--is-ancestor', mapping['target_sha'], ancestor)
    elif mapping['target_sha'] != rename_source:
        fail('migration rename manifest target mismatch')
    canonical = re.compile(r'supabase/migrations/(\d{14})_(\d{4}_.+\.sql)')
    renamed = {}
    for item in mapping['renames']:
        old, new, blob = item['from'], item['to'], item['blob']
        a, b = canonical.fullmatch(old), canonical.fullmatch(new)
        if (not a or not b or a[2] != b[2] or a[1] == b[1] or old in renamed or
            old in base_tree or new in expected or official_tree.get(old) != blob or
            base_tree.get(new) != blob or
            not any(Path(p).name.startswith(a[1] + '_') for p, _ in pins)):
            fail('unjustified upstream migration rename: ' + old)
        expected[new] = expected.pop(old)
        renamed[old] = new
    order = [renamed.get(p, p) for p in sorted(official_tree)]
    if order != sorted(order):
        fail('upstream migration order changed')
    if current_tree != expected:
        fail('migration tree differs from official source + pinned ELUS chain + declared renames')
    timestamps = []
    numbers = []
    for path in current_tree:
        match = canonical.fullmatch(path)
        if match:
            timestamps.append(match[1])
            numbers.append(match[2][:4])
        elif path not in official_tree:
            fail('unrecognized custom migration name: ' + path)
    if len(timestamps) != len(set(timestamps)) or len(numbers) != len(set(numbers)):
        fail('duplicate migration timestamp or number')
    committed = BASELINE.read_bytes()
    if tag == 'v1.153.0':
        verify_materialized_v1153(official, custom, committed)
    elif committed != reconcile(official, custom, paths):
        fail('baseline differs from pinned upstream + byte-exact ELUS migrations + final ACL sweep')
    verify_security(committed)
    print(json.dumps({
        'stage': 'ELUS_UPGRADE_SQL_SOURCE_PARITY_PASSED_NOT_APPLIED',
        'official_commit': actual, 'release': tag, 'head': git('rev-parse', 'HEAD').decode().strip(),
        'baseline_bytes': len(committed), 'baseline_sha256': hashlib.sha256(committed).hexdigest(),
        'official_migrations': len(official_tree), 'elus_migrations': len(pins),
        'renamed_migrations': len(renamed), 'final_acl_sweep': True,
    }, indent=2))


def main():
    if git('status', '--porcelain').strip():
        fail('checkout dirty; cannot attest source')
    if TARGET_CONFIG.is_file():
        verify_materialized_target()
        return
    # Source the published official tag; reject a re-tag or unexpected SHA.
    git('fetch', '--no-tags', '--depth=1', 'https://github.com/melgarafael/DeskcommCRM.git',
        f'+refs/tags/{OFFICIAL_TAG}:refs/elus-v1108-official')
    actual = git('rev-parse', 'refs/elus-v1108-official^{commit}').decode().strip()
    if actual != OFFICIAL_SHA:
        fail('upstream tag commit differs from independently pinned SHA')
    official = git('show', f'{actual}:supabase/baseline.sql')
    custom = [Path(path).read_bytes() for path in MIGRATIONS]
    result = reconcile(official, custom)
    committed = BASELINE.read_bytes()
    if committed != result:
        fail('baseline differs from official v1.108 + four byte-exact ELUS migrations + final ACL sweep')
    verify_security(committed)
    print(json.dumps({
        'stage': 'ELUS_V1108_SQL_SOURCE_PARITY_PASSED_NOT_APPLIED',
        'official_commit': actual,
        'baseline_bytes': len(committed),
        'baseline_sha256': hashlib.sha256(committed).hexdigest(),
        'migration_count': len(MIGRATIONS),
        'final_acl_sweep': True,
    }, indent=2))


if __name__ == '__main__':
    main()
