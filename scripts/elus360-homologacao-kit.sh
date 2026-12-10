#!/usr/bin/env bash
# Exercita os entrypoints CANONICOS da release, nao reimplementa instalacao.
set -Eeuo pipefail
no_go() { printf 'ELUS_KIT_NO_GO: %s\n' "$1" >&2; exit 3; }
[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] ||
  no_go 'runner GitHub hospedado obrigatorio'
[ "${GITHUB_REPOSITORY:-}" = OARANHA/elus360 ] || no_go 'repositorio incorreto'
[ "$(uname -s)/$(uname -m)" = Linux/x86_64 ] || no_go 'Linux AMD64 obrigatorio'
for x in ELUS360_SUPABASE_URL ELUS360_SUPABASE_SERVICE_ROLE_KEY ELUS360_PORTAINER_API_KEY SUPABASE_DB_ADMIN_URL SUPABASE_ACCESS_TOKEN DOCKER_HOST DOCKER_CONTEXT; do
  [ -z "$(printenv "$x" 2>/dev/null || true)" ] || no_go 'configuracao operacional inesperada'
done
[ "$(docker context inspect --format '{{.Endpoints.docker.Host}}')" = unix:///var/run/docker.sock ] ||
  no_go 'Docker nao e local'
[ -z "$(docker ps -aq)" ] || no_go 'runner ja possui containers'
[ -d "${RUNNER_TEMP:?}" ] || no_go 'temp ausente'
# Este modo mede a correção proposta, não homologa a release imutável.
mode=published
candidate_sha=
candidate_source=
if [ "$#" -ne 0 ]; then
  [ "$#" = 1 ] && [ "$1" = --candidate-oci ] || no_go 'argumentos invalidos'
  [ "${GITHUB_EVENT_NAME:-}" = pull_request ] || no_go 'candidato exige PR'
  [[ "${ELUS_KIT_CANDIDATE_SHA:-}" =~ ^[a-f0-9]{40}$ ]] || no_go 'SHA candidato ausente'
  candidate_sha="$(git -C "${GITHUB_WORKSPACE:?}" rev-parse HEAD)"
  [ "$candidate_sha" = "$ELUS_KIT_CANDIDATE_SHA" ] &&
    [ -z "$(git -C "$GITHUB_WORKSPACE" status --porcelain)" ] || no_go 'checkout candidato divergente'
  candidate_source="$GITHUB_WORKSPACE/hostgator-setup-kit/_common.sh"
  mode=candidate
fi
# A prova histórica do candidato permanece pinada à v1.137.0.
# O modo publicado mede exclusivamente a release oficial corrigida.
if [ "$mode" = candidate ]; then
  release=v1.137.0
  sha=37f869d784ef2b5a3882b562347627dceffca4de
  app_digest=872c70040a0e339933a746c9fbfd89a02a5eb4c2f096294eae3522c7acdd0fce
  worker_digest=08377e0567ed12a5eba9678151b6c7bfeedabbf2024c66da761c0bfb3e0c3232
  scheduler_digest=4dc7b09859b6c53abc1ddf71b51225d0af0b66890c15d13e0860ddda46913325
else
  release=v1.137.1
  sha=d85c7c4c667ba78e3d95fbe3385387799459c8ac
  app_digest=1aca97c5a56f0fe202b8d16e848aa3118e28b4d1c131becdda83b955a7f73d27
  worker_digest=67f22f03843f69e493ffcf76a56bcc487f676b1b9f2a20547415d29278c4ba85
  scheduler_digest=2ef90560a309993849043fdc37c66ef69b8cd46489093686c0344fb98da62769
fi
domain=elus-kit.test
work="$(mktemp -d "$RUNNER_TEMP/elus-kit.XXXXXX")"
chmod 700 "$work"
# Logs e credenciais sinteticas ficam somente no runner efemero; nao publicar artefatos.
# O runner e descartado pelo GitHub. Nao apagar bind mounts de containers ativos.
# Emitir apenas categorias constantes e metadados de estado, nunca logs brutos.
kit_failure_categories() {
  local scope="$1" file="$2" label pattern
  while IFS='|' read -r label pattern; do
    if grep -Eiq -- "$pattern" "$file"; then
      printf 'ELUS_KIT_CAUSE_HINT scope=%s category=%s\n' "$scope" "$label"
    fi
  done <<'PATTERNS'
registry|failed to resolve reference|pull access denied|toomanyrequests|too many requests|manifest unknown|unauthorized:|denied: requested access|failed to fetch anonymous token
network|context deadline exceeded|i/o timeout|TLS handshake timeout|no such host|connection refused|connection reset by peer
compose_config|invalid compose project|validating .*compose|additional property|undefined service|invalid interpolation|failed to parse|unsupported config option
health|is unhealthy|healthcheck failed|dependency failed to start|container .* exited
bind|port is already allocated|address already in use|error mounting|invalid mount config|bind source path does not exist
resources|no space left on device|out of memory|cannot allocate memory
permissions|permission denied|operation not permitted
postgres|database system is starting up|password authentication failed|could not open file|FATAL:|PANIC:
PATTERNS
}
kit_supavisor_probe() {
  local id="$1" image hard rc=0 fixed_rc=0
  image="$(docker inspect --format '{{.Image}}' "$id" 2>"$work/pooler-image.log")" || return 0
  [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || return 0
  # Same local image, no credentials, network, host mounts or build.
  if docker run --rm --pull never --network none --entrypoint /bin/sh "$image" -c 'ulimit -Hn' >"$work/pooler-limit.log" 2>&1; then
    hard="$(cat "$work/pooler-limit.log")"
    [[ "$hard" =~ ^[0-9]{1,12}$ || "$hard" = unlimited ]] || hard=unknown
    printf 'ELUS_KIT_POOLER_NOFILE_HARD value=%s\n' "$hard"
  fi
  docker run --rm --pull never --network none "$image" /bin/true >"$work/pooler-entrypoint.log" 2>&1 || rc=$?
  printf 'ELUS_KIT_POOLER_ENTRYPOINT rc=%s\n' "$rc"
  if [ "$rc" -ne 0 ] && grep -Eiq 'ulimit.*(cannot modify limit|operation not permitted|permission denied)' "$work/pooler-entrypoint.log"; then
    printf 'ELUS_KIT_POOLER_SIGNATURE nofile\n'
    docker run --rm --pull never --network none --ulimit nofile=100000:100000 "$image" /bin/true >"$work/pooler-counterproof.log" 2>&1 || fixed_rc=$?
    printf 'ELUS_KIT_POOLER_COUNTERPROOF nofile_100000 rc=%s\n' "$fixed_rc"
  fi
  if grep -Eiq '42501|insufficient_privilege|permission denied for schema _supavisor' "$work/container.log"; then
    printf 'ELUS_KIT_POOLER_SIGNATURE sql_privilege\n'
  fi
  if grep -Eiq 'pooler\.exs.*(permission denied|operation not permitted)|(permission denied|operation not permitted).*pooler\.exs' "$work/container.log"; then
    printf 'ELUS_KIT_POOLER_SIGNATURE pooler_file\n'
  fi
  if grep -Eiq 'ulimit.*(cannot modify limit|operation not permitted|permission denied)' "$work/container.log"; then
    printf 'ELUS_KIT_POOLER_SIGNATURE native_nofile\n'
  fi
}
kit_supabase_failure_state() {
  # O clone canonico chama-se install; _common.sh deriva install-supabase.
  # Somente no runner descartavel ja validado; nenhuma operacao de escrita.
  local id svc status health exit_code oom count=0 rc=0
  local project=install-supabase
  kit_failure_categories install "$work/install.log"
  if [ -f "$work/install/.runtime/supabase/.env" ]; then
    (cd "$work/install/.runtime/supabase" && env -i PATH="$PATH" HOME="$HOME" COMPOSE_PROJECT_NAME="$project" docker compose config --quiet) >"$work/compose-config.log" 2>&1 || rc=$?
    printf 'ELUS_KIT_COMPOSE_CONFIG rc=%s\n' "$rc"
    kit_failure_categories compose_config "$work/compose-config.log"
  fi
  if ! docker ps -aq --filter "label=com.docker.compose.project=$project" >"$work/supabase-ids" 2>"$work/docker-ps.log"; then
    printf 'ELUS_KIT_DOCKER_QUERY_FAILED\n'
    kit_failure_categories docker_ps "$work/docker-ps.log"
    return 0
  fi
  while IFS= read -r id; do
    [[ "$id" =~ ^[a-f0-9]{12,64}$ ]] || continue
    count=$((count + 1))
    if ! read -r svc status health exit_code oom < <(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$id" 2>"$work/inspect.log"); then
      printf 'ELUS_KIT_CONTAINER_INSPECT_FAILED\n'
      continue
    fi
    case "$svc" in studio|api-gw|auth|rest|realtime|storage|imgproxy|meta|functions|db|supavisor) ;; *) svc=other;; esac
    case "$status" in created|running|paused|restarting|removing|exited|dead) ;; *) status=unknown;; esac
    case "$health" in starting|healthy|unhealthy|none) ;; *) health=unknown;; esac
    [[ "$exit_code" =~ ^[0-9]{1,3}$ ]] || exit_code=unknown
    case "$oom" in true|false) ;; *) oom=unknown;; esac
    printf 'ELUS_KIT_CONTAINER service=%s state=%s health=%s exit=%s oom=%s\n' "$svc" "$status" "$health" "$exit_code" "$oom"
    if [ "$status" != running ] || [ "$health" = unhealthy ] || [ "$health" = starting ]; then
      # Nem o texto do healthcheck nem logs podem sair do runner.
      docker logs --tail 100 "$id" >"$work/container.log" 2>&1 || true
      kit_failure_categories "$svc" "$work/container.log"
      if [ "$svc" = supavisor ]; then kit_supavisor_probe "$id" || true; fi
    fi
  done < "$work/supabase-ids"
  printf 'ELUS_KIT_SUPABASE_CONTAINERS count=%s\n' "$count"
}
run_native() {
  local step="$1" rc=0 marker
  shift
  env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 "$@" >"$work/$step.log" 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'ELUS_KIT_NATIVE_EXIT step=%s rc=%s\n' "$step" "$rc"
    # Emitir somente rotulos constantes, nunca linhas do log nem valores capturados.
    # Os entrypoints e setup.sh podem imprimir credenciais sinteticas.
    for marker in ELUS_DISTRIBUTION_NO_GO 'backup preventivo falhou' 'app não respondeu' 'Supabase nao' 'no space left on device' 'manifest unknown' 'connection refused' 'rate limit' 'too many requests' 'permission denied' 'unbound variable' 'Não consegui ler o Compose oficial' 'Compose oficial inválido' 'não oferece linux/amd64' 'O instalador oficial do Supabase falhou' 'SHA-256' 'port is already allocated' 'context deadline exceeded'; do
      if grep -Fiq "$marker" "$work/$step.log"; then printf 'ELUS_KIT_DIAGNOSTIC %s\n' "$marker"; fi
    done
    for marker in 'Conferindo Supabase' 'Preparando o Supabase self-hosted' 'Subindo o Supabase local' 'Configurando o CRM sem perguntas adicionais' 'Banco de dados e domínio' 'Aguardando o app ficar saudável'; do
      if grep -Fq "$marker" "$work/$step.log"; then printf 'ELUS_KIT_PHASE_REACHED %s\n' "$marker"; fi
    done
    if [ "$step" = install ] && grep -Fq 'Subindo o Supabase local' "$work/$step.log"; then
      kit_supabase_failure_state || true
    fi
    no_go "$step falhou; log privado descartado com o runner"
  fi
  printf 'ELUS_KIT_STEP_OK %s\n' "$step"
}
# O instalador escolhe a latest oficial. Recusar antes de instalar se ela mudou.
# Apenas o preflight do runner usa o token read-only. O kit publicado continua
# consultando GitHub/GHCR sem autenticacao herdada, via run_native (env -i).
check_latest_release() {
  local code rc=0
  local -a headers=(-H 'Accept: application/vnd.github+json')
  if [ -n "${ELUS_KIT_READ_TOKEN:-}" ]; then
    headers+=(-H "Authorization: Bearer $ELUS_KIT_READ_TOKEN")
  elif [ "$mode" = published ]; then
    no_go 'token de leitura do runner ausente'
  fi
  code="$(curl -q -sS --max-time 30 "${headers[@]}" -o "$work/latest.json" -w '%{http_code}' https://api.github.com/repos/OARANHA/elus360/releases/latest 2>"$work/latest.err")" || rc=$?
  unset ELUS_KIT_READ_TOKEN
  [[ "$code" =~ ^[0-9]{3}$ ]] || code=000
  printf 'ELUS_KIT_LATEST_HTTP status=%s curl_rc=%s\n' "$code" "$rc"
  [ "$rc" = 0 ] && [ "$code" = 200 ] || no_go 'consulta latest oficial falhou'
  jq -e --arg t "$release" --arg s "$sha" '.tag_name == $t and .target_commitish == $s and .draft == false and .prerelease == false' "$work/latest.json" >/dev/null ||
    no_go 'latest oficial mudou ou resposta invalida'
}
check_latest_release
run_native clone git clone --depth 1 --branch "$release" https://github.com/OARANHA/elus360.git "$work/install"
cd "$work/install"
[ "$(git rev-parse HEAD)" = "$sha" ] && [ "$(git remote get-url origin)" = https://github.com/OARANHA/elus360.git ] ||
  no_go 'checkout da release incorreto'
[ -z "$(git status --porcelain)" ] && [ ! -e .env ] && [ ! -e .runtime ] ||
  no_go 'checkout nao esta limpo'
if [ "$mode" = candidate ]; then
  # Aplicar somente a alteracao causal comprovada. O checkout local nao
  # representa uma tag corrigida e nunca pode ser publicado por este job.
  python3 - "$candidate_source" hostgator-setup-kit/_common.sh <<'PY'
import pathlib, sys
source, target = map(pathlib.Path, sys.argv[1:])
old = (b"Accept: application/vnd.oci.image.index.v1+json,"
       b"application/vnd.docker.distribution.manifest.list.v2+json,"
       b"application/vnd.docker.distribution.manifest.v2+json")
new = old + b",application/vnd.oci.image.manifest.v1+json"
base = target.read_bytes()
candidate = source.read_bytes()
if base.count(old) != 1 or candidate != base.replace(old, new):
    raise SystemExit("ELUS_KIT_NO_GO: diff candidato nao corresponde exclusivamente ao media type OCI")
target.write_bytes(candidate)
PY
  [ "$(git diff --name-only HEAD)" = hostgator-setup-kit/_common.sh ] ||
    no_go 'overlay candidato inesperado'
  printf 'ELUS_KIT_CANDIDATE_OVERLAY_OK base=%s candidate=%s\n' "$sha" "$candidate_sha"
  # Antes de provisionar Supabase, medir o portao real com a funcao corrigida.
  env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 bash -c '
    source hostgator-setup-kit/_common.sh
    for name in elus360 elus360-worker elus360-scheduler elus360-voice-agent; do
      status="$(ghcr_status "$name" "$1")"
      [[ "$status" =~ ^[0-9]{3}$ ]] || status=000
      printf "ELUS_KIT_CANDIDATE_REGISTRY image=%s http=%s\n" "$name" "$status"
      [ "$status" = 200 ] || exit 3
    done
  ' _ "${release#v}" || no_go 'preflight real do candidato falhou'
fi
printf 'ELUS_KIT_RESOURCES\n'
df -h "$work"
# Contrato server-only ja existente: o dominio .test nao tem TLS publico.
# Nao alterar o kit/Caddy, nao desabilitar verificacao TLS, nao usar chaves externas.
(umask 077; printf 'SUPABASE_SERVER_URL=http://supabase-envoy:8000\n' > .env)
# Supavisor 2.9.12 (self-hosted/v0.8.1) exige RLIMIT_NOFILE=100000.
# Job 148500437001: hard 65536, entrypoint rc=1; com nofile 100000, rc=0.
# Preparar SOMENTE o Docker do runner hospedado vazio. Nao alterar a tag,
# os arquivos Compose publicados, o entrypoint, os healthchecks ou a VPS.
prepare_kit_runner_nofile() {
  local image=supabase/supavisor:2.9.12
  local hard cfg=/etc/docker/daemon.json
  docker pull "$image" >"$work/pooler-preflight.log" 2>&1 ||
    no_go 'pull da imagem pinada do Supavisor falhou'
  hard="$(docker run --rm --pull never --network none --entrypoint /bin/sh "$image" -c 'ulimit -Hn' 2>"$work/pooler-preflight.log")" ||
    no_go 'nao consegui medir nofile no container'
  if [ "$hard" != unlimited ]; then
    [[ "$hard" =~ ^[0-9]{1,12}$ ]] || no_go 'limite nofile invalido'
    if (( 10#$hard < 100000 )); then
      [ -z "$(docker ps -aq)" ] || no_go 'runner deixou de estar vazio'
      # Preservar as demais opcoes do daemon, sem imprimir configuracao.
      if sudo test -f "$cfg"; then
        sudo cat "$cfg" >"$work/docker-daemon.original.json"
      else
        printf '{}\n' >"$work/docker-daemon.original.json"
      fi
      jq -e 'if type != "object" then error("invalid daemon config") else . end
        | .["default-ulimits"].nofile |= ((. // {}) + {
          Name: "nofile",
          Soft: ([.Soft // 0, 100000] | max),
          Hard: ([.Hard // 0, .Soft // 0, 100000] | max)
        })' "$work/docker-daemon.original.json" >"$work/docker-daemon.candidate.json" ||
        no_go 'nao consegui preparar configuracao do Docker descartavel'
      sudo dockerd --validate --config-file "$work/docker-daemon.candidate.json" >"$work/docker-daemon.validate.log" 2>&1 ||
        no_go 'configuracao candidata do Docker invalida'
      sudo install -m 0600 "$work/docker-daemon.candidate.json" "$cfg"
      sudo systemctl restart docker >"$work/docker-daemon.restart.log" 2>&1 ||
        no_go 'reinicio do Docker descartavel falhou'
      [ "$(docker context inspect --format '{{.Endpoints.docker.Host}}')" = unix:///var/run/docker.sock ] &&
        [ -z "$(docker ps -aq)" ] || no_go 'Docker local vazio nao confirmado apos reinicio'
      echo 'ELUS_KIT_RUNNER_NOFILE_CONFIGURED minimum=100000'
    fi
  fi
  hard="$(docker run --rm --pull never --network none --entrypoint /bin/sh "$image" -c 'ulimit -Hn' 2>"$work/pooler-preflight.log")" ||
    no_go 'nao consegui confirmar nofile'
  if [ "$hard" != unlimited ]; then
    [[ "$hard" =~ ^[0-9]{1,12}$ ]] && (( 10#$hard >= 100000 )) ||
      no_go 'limite nofile insuficiente apos preflight'
  fi
  docker run --rm --pull never --network none "$image" /bin/true >"$work/pooler-preflight.log" 2>&1 ||
    no_go 'entrypoint nativo do Supavisor ainda falha'
  printf 'ELUS_KIT_RUNNER_NOFILE_OK hard=%s\n' "$hard"
}
prepare_kit_runner_nofile
run_native install bash hostgator-setup-kit/install-single-server.sh --domain "$domain"
[ "$(git rev-parse HEAD)" = "$sha" ] || no_go 'instalador escolheu outra release'
if [ "$mode" = candidate ]; then
  cmp -s "$candidate_source" hostgator-setup-kit/_common.sh &&
    [ "$(git diff --name-only HEAD)" = hostgator-setup-kit/_common.sh ] ||
    no_go 'instalador removeu o overlay ou alterou outros arquivos rastreados'
fi
# Usar o compose e as conexoes do kit, nao recriar sua topologia.
source hostgator-setup-kit/_common.sh
enter_project
[ "$SINGLE_SERVER" = 1 ] && [ "$DOMAIN" = "$domain" ] &&
  [ "$NEXT_PUBLIC_SUPABASE_URL" = "https://$domain" ] &&
  [ "$SUPABASE_SERVER_URL" = http://supabase-envoy:8000 ] &&
  [[ "$SUPABASE_INTERNAL_URL" =~ ^http://127\.0\.0\.1:[0-9]+$ ]] &&
  [[ "$SUPABASE_DB_URL" == *@supabase-db:5432/postgres ]] &&
  [ "$SENTRY_DSN" = off ] || no_go 'configuracao nao isolada'
assert_health() {
  local role id actual ref
  for role in app worker scheduler; do
    id="$(dc ps -q "$role")"
    [ -n "$id" ] && [ "$(docker inspect --format '{{.State.Running}}' "$id")" = true ] ||
      no_go "$role nao esta rodando"
    case "$role" in
      app) ref="${IMG_NS}/elus360:${release#v}@sha256:${app_digest}";;
      worker) ref="${IMG_NS}/elus360-worker:${release#v}@sha256:${worker_digest}";;
      scheduler) ref="${IMG_NS}/elus360-scheduler:${release#v}@sha256:${scheduler_digest}";;
    esac
    actual="$(docker inspect --format '{{.Image}}' "$id")"
    [ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$actual")" = "$sha" ] ||
      no_go "$role revision incorreta"
    docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$actual" |
      grep -Fx "${ref%%:*}@${ref#*@}" >/dev/null ||
      no_go "$role digest incorreto"
  done
  # Health funcional, nao apenas socket; e auth real pelo gateway local.
  dc exec -T app node -e 'fetch("http://127.0.0.1:3000/api/v1/health").then(async r=>{const j=await r.json();process.exit(r.ok&&j.data?.status==="healthy"&&j.data?.version===process.argv[1]?0:1)}).catch(()=>process.exit(1))' "$sha" ||
    no_go 'health app ou SHA divergente'
  dc exec -T worker node -e 'fetch("http://127.0.0.1:8787/healthz").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' ||
    no_go 'health worker falhou'
  jq -n --arg email "$OWNER_EMAIL" --arg password "$OWNER_PASSWORD" '{email:$email,password:$password}' |
    curl -fsS --max-time 20 -H "apikey: $NEXT_PUBLIC_SUPABASE_ANON_KEY" -H 'Content-Type: application/json' \
      --data-binary @- "$SUPABASE_INTERNAL_URL/auth/v1/token?grant_type=password" >"$work/auth.json" ||
    no_go 'login Auth local falhou'
  jq -e --arg email "$OWNER_EMAIL" '.user.email == $email and (.access_token | type == "string" and length > 0)' "$work/auth.json" >/dev/null ||
    no_go 'Auth nao emitiu sessao do dono'
  rm -f "$work/auth.json"
}
psql_local() {
  dc_supabase exec -T db psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"
}
assert_health
[ "$mode" != published ] || echo "ELUS_KIT_INSTALL_OK $sha"
# Fixture usa o schema real e a organizacao criada pelo instalador.
psql_local -q <<'SQL'
insert into public.contacts (id,organization_id,name)
select '33333333-0000-4000-8000-000000000013', id, 'elus-kit-fixture'
from public.organizations where slug='minha-empresa';
SQL
assert_fixture() {
  [ "$(psql_local -Atc "select name from public.contacts where id='33333333-0000-4000-8000-000000000013'")" = elus-kit-fixture ] ||
    no_go 'fixture ausente'
}
assert_fixture
if [ "$mode" = candidate ]; then
  printf 'ELUS_KIT_CANDIDATE_INSTALL_OK base=%s candidate=%s\n' "$sha" "$candidate_sha"
  cat >> "$GITHUB_STEP_SUMMARY" <<EOF
### Candidato OCI — instalação real em ambiente descartável
- Fonte candidata: $candidate_sha; release base $release ($sha).
- Única alteração na cópia local: negociação de manifesto OCI simples em ghcr_status.
- Instalador real, Supabase self-hosted, imagens publicadas verificadas, health, Auth e fixture sintética.
- Docker nofile >=100000; domínio reservado .test.
- NÃO é homologação da tag publicada nem autorização para merge, publicação ou produção.
- Update/backup e homologação integral da versão corretiva permanecem gates pós-publicação.
EOF
  exit 0
fi
# O instalador sempre escolhe latest; refazer a MESMA release exercita update.sh
# completo, com backup e reconciliacao, mas nao substitui upgrade entre versoes.
run_native update bash hostgator-setup-kit/update.sh --to "$release" --force
load_env .env
assert_health
assert_fixture
shopt -s nullglob
dumps=(backups/db-*.sql.gz)
[ "${#dumps[@]}" -gt 0 ] || no_go 'update nao produziu backup'
dump="${dumps[-1]}"
gzip -t "$dump" || no_go 'backup corrompido'
gzip -dc "$dump" | grep -F 'elus-kit-fixture' >/dev/null ||
  no_go 'fixture nao consta no backup preventivo'
storage="backups/storage-${dump#backups/db-}"
storage="${storage%.sql.gz}.tgz"
[ -s "$storage" ] && tar -tzf "$storage" >/dev/null ||
  no_go 'snapshot Storage ausente ou invalido'
echo "ELUS_KIT_UPDATE_BACKUP_OK $sha"
cat >> "$GITHUB_STEP_SUMMARY" <<EOF
### Kit oficial $release
- install-single-server.sh -> install.sh reais; checkout da tag, Supabase self-hosted, app/worker/scheduler, health SHA e Auth local.
- update.sh --to $release --force real: backup preventivo, fixture preservada e snapshot Storage legivel.
- Sem build local, sem producao e sem credenciais externas.
- Pre-requisito do host: Docker com hard nofile >= 100000; configurado somente no runner descartavel quando necessario. Nao certifica instalacao em host com limite inferior.
- Limites: dominio reservado .test, transporte server-only privado; HTTPS publico, login de navegador, runtime de voz, restore integral e upgrade entre releases pelo entrypoint nao comprovados por este job.
EOF
