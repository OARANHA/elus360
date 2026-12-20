#!/usr/bin/env bash
# Hosted Supabase + Portainer Vigia, explicit release-only upgrade.
# Hosted production uses a reviewed release delta, not the self-host baseline.
# NEVER invoke update.sh (wrong compose topology).
set -euo pipefail
cd "$(dirname "$0")/.."

no_go() { printf 'ELUS_DISTRIBUTION_NO_GO: %s\n' "$1" >&2; exit 3; }

TAG="${1:-}"
MODE="${2:---preflight}"
[[ "$TAG" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || no_go 'release invalida'
[[ "$MODE" = --preflight || "$MODE" = --execute || "$MODE" = --schema-only ]] || no_go 'modo invalido'
[ "$(uname -s)" = Linux ] && [[ "$(uname -m)" =~ ^(x86_64|amd64)$ ]] ||
  no_go 'somente Linux AMD64'
[ -s supabase/baseline.sql ] || no_go 'baseline do fork ausente'

# Fail-closed antes de qualquer DDL e do preflight remoto: contrato deve
# corresponder exatamente a tag. v1.108.0 veio com contrato v1.102.1.
if ! python3 - "$TAG" <<'PY'
import json
import sys
from pathlib import Path
try:
    contract = json.loads(Path('deploy/elus360-schema-contract.json').read_text(encoding='utf-8'))
    if contract.get('schema_version') != 1 or contract.get('release') != sys.argv[1]:
        sys.exit(1)
except (OSError, ValueError):
    sys.exit(1)
PY
then
  no_go 'contrato de esquema diverge da release; sem DDL ou redeploy'
fi
[ -n "${ELUS360_SUPABASE_URL:-}" ] && [ -n "${ELUS360_SUPABASE_SERVICE_ROLE_KEY:-}" ] ||
  no_go 'segredos do gate ausentes'
# O schema-only e o unico modo que o workflow oficial executa.
# Nunca conectar ao Portainer diretamente a partir de um runner GitHub.
# O deploy da stack e feito em gate administrativo separado pelo Remote-Ops-MCP.
if [ "$MODE" = --schema-only ]; then
  printf 'ELUS360_SCHEMA_ONLY: sem HTTP Portainer; deploy separado via Remote-Ops-MCP\n'
else
  [ -n "${ELUS360_PORTAINER_API_KEY:-}" ] || no_go 'token Portainer ausente'
  # Caminho legado: fora do workflow de producao; exige aprovacao distinta.
  if [ "$MODE" = --execute ]; then
    python3 scripts/elus360-portainer-redeploy.py --release "$TAG" --pre-migration
  else
    python3 scripts/elus360-portainer-redeploy.py --release "$TAG"
    exit 0
  fi
fi

[ "${ELUS360_DEPLOY_APPROVAL:-}" = "DEPLOY-ELUS360:$TAG" ] ||
  no_go 'aprovacao especifica da release ausente'
# Dispensa excepcional, explicita e rastreavel do proprietario, por release.
# Nao afirma existencia ou restaurabilidade de backup e nunca autoriza redeploy.
if [[ "${ELUS360_BACKUP_POLICY:-}" != verified ]]; then
  [[ "$MODE" == --schema-only &&
     "${ELUS360_BACKUP_POLICY:-}" == "DISPENSO-COMPROVACAO:$TAG" &&
     # Release is authorized by exact TAG confirmation, never a generic waived token.
     "${GITHUB_EVENT_NAME:-}" == workflow_dispatch && "${GITHUB_RUN_ATTEMPT:-}" == 1 &&
     "${GITHUB_ACTOR:-}" == OARANHA && "${GITHUB_TRIGGERING_ACTOR:-}" == OARANHA &&
     "${GITHUB_WORKFLOW_REF:-}" == OARANHA/elus360/.github/workflows/elus360-portainer-upgrade.yml@refs/heads/main ]] ||
    no_go 'backup restauravel verificado e obrigatorio sem excecao especifica do proprietario'
  printf 'ELUS360_BACKUP_WAIVED: backup NAO verificado; proprietario=%s; release=%s; run=%s; apenas schema\n' "${GITHUB_ACTOR}" "$TAG" "${GITHUB_RUN_ID:-unknown}" >&2
fi
[ -n "${SUPABASE_DB_ADMIN_URL:-}" ] || no_go 'admin URL de esquema ausente'
command -v docker >/dev/null 2>&1 || no_go 'docker requerido para psql efemero'
# The database host must belong to the same Supabase project as the API gate.
python3 - <<'PY' || exit 3
import os, re, sys
from urllib.parse import urlparse
api = urlparse(os.environ['ELUS360_SUPABASE_URL'])
ref = (api.hostname or '').split('.')[0]
db = urlparse(os.environ['SUPABASE_DB_ADMIN_URL'])
host = db.hostname or ''
username = db.username or ''
direct = host == f'db.{ref}.supabase.co'
pooler = host.endswith('.pooler.supabase.com') and username.endswith('.' + ref)
if not re.fullmatch(r'[a-z0-9]{20}', ref) or db.scheme not in ('postgres', 'postgresql') or not (direct or pooler):
    print('ELUS_DISTRIBUTION_NO_GO: conexao admin nao pertence ao Supabase da stack', file=sys.stderr)
    sys.exit(3)
PY

# Exact source before database mutation. Never use upstream Deskcomm releases.
source hostgator-setup-kit/_common.sh
if [ "$MODE" = --schema-only ]; then
  # Workflow_dispatch already checked release/main before checkout (without secrets).
  # Recheck via authenticated GitHub CLI; the generic self-host helper uses
  # anonymous curl and can fail on API rate limits despite a valid release.
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "${GITHUB_REPOSITORY:-}" = OARANHA/elus360 ] &&
    [ "${GITHUB_REF:-}" = refs/heads/main ] || no_go 'schema-only exige workflow oficial na main'
  [[ "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || no_go 'SHA do workflow invalido'
  [ -n "${GH_TOKEN:-}" ] && command -v gh >/dev/null 2>&1 ||
    no_go 'token GitHub de leitura ausente para verificar release'
  release_ok="$(gh api "repos/OARANHA/elus360/releases/tags/$TAG" \
    --jq '.draft == false and .prerelease == false and .published_at != null' 2>/dev/null)" ||
    no_go 'release oficial indisponivel na verificacao autenticada'
  [ "$release_ok" = true ] || no_go 'release nao publicada ou prerelease'
  tag_ref="$(gh api "repos/OARANHA/elus360/git/ref/tags/$TAG" \
    --jq '.object.type + " " + .object.sha' 2>/dev/null)" ||
    no_go 'ref da tag nao encontrado na verificacao autenticada'
  read -r tag_type tag_sha <<< "$tag_ref"
  [ "$tag_type" = commit ] && [[ "$tag_sha" =~ ^[0-9a-f]{40}$ ]] ||
    no_go 'tag nao aponta diretamente para commit valido'
  main_sha="$(gh api "repos/OARANHA/elus360/branches/main" --jq '.commit.sha' 2>/dev/null)" ||
    no_go 'SHA da main indisponivel na verificacao autenticada'
  [ "$tag_sha" = "$main_sha" ] && [ "$tag_sha" = "$GITHUB_SHA" ] ||
    no_go 'tag, workflow e main divergem; sem DDL'
  [ "$(git rev-parse --verify "refs/tags/$TAG")" = "$tag_sha" ] ||
    no_go 'tag local diverge do GitHub autenticado'
else
  # O instalador/updater self-host continua usando a verificacao canonica.
  elus360_release_tag_comprovada "$TAG" || no_go 'tag nao publicada ou fora da main'
fi
[ "$(git rev-parse HEAD)" = "$(git rev-list -n1 "$TAG")" ] ||
  no_go 'execute o upgrade do checkout exato da release'
[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$(git rev-parse HEAD)" ] ||
  no_go 'main avancou; release nao equivale a git main da stack Portainer'

# Hosted production: explicit source + exact reviewed plan, never replay baseline.
# The read-only contract is not a substitute for isolated parity/data rehearsal.
if [ "$MODE" = --schema-only ]; then
  SOURCE="${ELUS360_SCHEMA_SOURCE:-}"
  PLAN_SHA="${ELUS360_SCHEMA_PLAN_SHA256:-}"
  [[ "$SOURCE" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] &&
    [[ "$PLAN_SHA" =~ ^[0-9a-f]{64}$ ]] || no_go 'origem comprovada e hash do plano incremental obrigatorios'
  source_ok="$(gh api "repos/OARANHA/elus360/releases/tags/$SOURCE" --jq '.draft == false and .prerelease == false and .published_at != null' 2>/dev/null)" ||
    no_go 'release de origem indisponivel'
  [ "$source_ok" = true ] || no_go 'origem nao publicada'
  source_ref="$(gh api "repos/OARANHA/elus360/git/ref/tags/$SOURCE" --jq '.object.type + " " + .object.sha' 2>/dev/null)" ||
    no_go 'tag de origem indisponivel'
  [ "$source_ref" = "commit $(git rev-parse --verify "refs/tags/$SOURCE")" ] ||
    no_go 'origem local diverge do GitHub'
  migrations="$(python3 scripts/elus360-schema-delta.py --source "$SOURCE" --target "$TAG" --approved-sha256 "$PLAN_SHA" --paths)" ||
    no_go 'plano incremental recusado; sem DDL'
  tmp="$(mktemp -d)"
  chmod 700 "$tmp"
  trap 'rm -rf "$tmp"' EXIT
  git show "refs/tags/$SOURCE:deploy/elus360-schema-contract.json" >"$tmp/source.json" ||
    no_go 'contrato da origem ausente'
  python3 scripts/elus360-portainer-schema-gate.py --release "$SOURCE" --contract "$tmp/source.json" ||
    no_go 'contrato da origem falhou; sem DDL'
  if [ -n "$migrations" ]; then
    # Dedicated descriptor prevents the container runner from consuming loop input.
    while IFS= read -r migration <&3; do
      printf 'ELUS360_DELTA_APPLY: %s\\n' "$migration"
      # One transaction per versioned migration; never retry after ambiguity.
      # Timeouts bound live lock contention; private log never printed.
      pg_container -e 'PGOPTIONS=-c lock_timeout=10s -c statement_timeout=120s' \\
        -v "$PWD/$migration:/migration.sql:ro" postgres:17-alpine \\
        psql "$(url_do_schema)" -X -q -v ON_ERROR_STOP=1 --single-transaction -f /migration.sql \\
        </dev/null >"$tmp/sql.log" 2>&1 ||
        no_go "migration falhou: $migration; nao repetir automaticamente; reconciliar catalogo"
    done 3<<< "$migrations"
    pg_container postgres:17-alpine psql "$(url_do_schema)" -X -v ON_ERROR_STOP=1 \
      -c "notify pgrst, 'reload schema';" >"$tmp/sql.log" 2>&1 ||
      no_go 'nao foi possivel solicitar recarga do PostgREST'
  else
    printf 'ELUS360_DELTA_NO_SQL: nenhuma DDL necessaria\n'
  fi
  python3 scripts/elus360-portainer-schema-gate.py --release "$TAG" ||
    no_go 'schema contract falhou apos delta'
  printf 'ELUS360_SCHEMA_GREEN: %s; nenhuma imagem ou stack modificada; liberar apenas apos validacao do runtime por Remote-Ops-MCP\n' "$TAG"
  exit 0
fi

# Legacy outside production workflow: preserve existing self-host reconciler.
log="$(mktemp)"
chmod 600 "$log"
trap 'rm -f "$log"' EXIT
pg_container postgres:17-alpine psql "$(url_do_schema)" -X -v ON_ERROR_STOP=1 -c \
  'create extension if not exists vector with schema public; create extension if not exists citext with schema public; create extension if not exists pg_trgm with schema public;' \
  >"$log" 2>&1 || no_go 'extensoes Supabase nao puderam ser verificadas'
reaplicar_baseline "$PWD/supabase/baseline.sql" "$log" ||
  no_go 'baseline incompleto ou conflito de migration; NENHUMA imagem atualizada'
# Check the real PostgREST API cache/schema after DDL before the Portainer mutation.
pg_container postgres:17-alpine psql "$(url_do_schema)" -X -v ON_ERROR_STOP=1 \
  -c "notify pgrst, 'reload schema';" >/dev/null 2>&1 ||
  no_go 'nao foi possivel solicitar recarga do PostgREST'
python3 scripts/elus360-portainer-schema-gate.py --release "$TAG" ||
  no_go 'schema contract falhou apos baseline'
# Caminho legado: nunca invocado pelo workflow de producao.
# A integracao Remote-Ops-MCP constitui gate administrativo externo separado.
python3 scripts/elus360-portainer-redeploy.py --release "$TAG" --execute
