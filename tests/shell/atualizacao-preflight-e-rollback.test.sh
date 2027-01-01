#!/usr/bin/env bash
# Prova dos critérios da issue #1955: o `update.sh` não pode deixar a
# instalação offline quando o registro de imagens não responde.
#
#   bash tests/shell/atualizacao-preflight-e-rollback.test.sh
#
# ## O defeito (instalação real HostGator, reproduzido 2x)
#
# Ao atualizar pela tela, o resolver do Docker saturou (`[resolver] more than
# 1024 concurrent queries`, `dial udp 8.8.4.4:53: i/o timeout`), o `pull` e o
# `up -d` morreram, o script caiu no fallback de CONSTRUÇÃO LOCAL (OOM no
# `next-build`) e o app saiu sem voltar: serviços em `Created`/`Exited`, 502
# para todo mundo, até um restart manual do Docker.
#
# ## Os três casos sob prova
#
#   1. PREFLIGHT FALHO NÃO PARA NADA — sem resposta do registro/DNS lá na
#      frente, o update recusa (RC 3) antes do backup, do checkout e de
#      qualquer `docker stop`: a versão atual segue no ar intocada;
#   2. SEM REGISTRO NO MEIO DO UPDATE — o build local NÃO é disparado por
#      padrão, o run termina com diagnóstico persistido, e NENHUM serviço
#      encerra em `Created`/`Exited` (o rollback devolve a versão anterior);
#   3. CONTROLE — uma release com imagens publicadas e pull disponível
#      atualiza sem compilar; DESKCOMM_BUILD_LOCAL=1 nunca autoriza build.
#
# Nada aqui toca a máquina de quem roda: `docker`, `crontab`, `flock`, `curl`
# e `uname` são dublês, nenhum contêiner sobe, nenhum crontab real é escrito, e
# o repositório git é descartável (mktemp).
set -uo pipefail
# Isolamento do git: um GIT_DIR herdado (suíte rodada de dentro de um hook ou
# de um `rebase --exec`) manda por cima de todo `cd`/`git init` dos
# repositórios descartáveis abaixo. Zera o ambiente local do git e dá a
# identidade por ambiente: nenhum teste aqui mede o autor.
unset $(git rev-parse --local-env-vars)
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t.t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t.t

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# O namespace das imagens, lido da FONTE (_common.sh) em vez de repetido aqui.
NS="$(sed -n 's/^IMG_NS="\(.*\)"$/\1/p' "$RAIZ/hostgator-setup-kit/_common.sh" | head -1)"
[ -n "$NS" ] || { echo "não consegui ler IMG_NS de _common.sh"; exit 1; }
export NS

falhas=0
ok()  { printf '  ✓ %s\n' "$1"; }
nao() { printf '  ✗ %s\n     esperava: %s\n     veio:     %s\n' "$1" "$2" "$3"; falhas=$((falhas + 1)); }
nao_contem() { ! grep -q -- "$1" "$2"; }

WORK="$(mktemp -d)"
# Guarda de raio de ação: com TMPDIR apontando para diretório inexistente o
# `mktemp` falha e WORK fica VAZIA — aí "$WORK/bin/docker" vira /bin/docker e os
# dublês sobrescrevem os binários da máquina de quem roda.
if [ -z "$WORK" ] || [ ! -d "$WORK" ] || [ "$WORK" = / ]; then
  echo "abortado: mktemp -d não devolveu um sandbox (WORK='$WORK')" >&2
  exit 1
fi
trap 'rm -rf "$WORK"' EXIT
REAL_UNAME="$(command -v uname)"
REAL_GIT="$(command -v git)"; export REAL_GIT

# ── Dublês ──────────────────────────────────────────────────────────────────
mkdir -p "$WORK/bin"
export DOCKER_LOG="$WORK/docker.log"
export FAKE_CRONTAB="$WORK/crontab.txt"
export DUB="$WORK/dub"
mkdir -p "$DUB"

# O `docker` é o teatro inteiro desta prova. Ele mantém um MODELO da
# instalação em `$DUB`:
#   registro        — o registro de imagens está alcançável (soma do apagão)
#   imagens-locais  — tags que existem no disco desta "VPS"
#   estado.txt      — "serviço estado" de cada contêiner (running/created/exited)
#
# E ele é fiel ao que aconteceu na VPS real: o `pull` morre E o registro some
# na mesma passada (é assim que um apagão de DNS se manifesta), o `up -d` com
# imagem que não está no disco deixa o serviço em `created` e sai 1, e o build
# do overlay publica a tag no disco.
cat > "$WORK/bin/docker" <<'DUBLE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$DOCKER_LOG"
ESTADO="$DUB/estado.txt"
# Caso 6: o daemon travado pelo resolver saturado — todo comando fica preso.
[ -f "$DUB/trava" ] && exec sleep 20

reg() {  # reg <serviço> <estado>
  local s="$1" e="$2" tmp="$ESTADO.tmp.$$"
  grep -v "^$s " "$ESTADO" 2>/dev/null > "$tmp" || true
  printf '%s %s\n' "$s" "$e" >> "$tmp"
  mv "$tmp" "$ESTADO"
}

# Caso 5: a versão NOVA sobe o app, mas o worker cai (`exited`) ou nem chega
# a existir no `ps` (`some`) — o critério 6 da issue. Vale para todo `up` da
# 1.102.0 (o do build e o do proxy); o da volta, na 1.101.0, sobe inteiro.
queda_da_versao_nova() {
  [ "${APP_IMAGE##*:}" = 1.102.0 ] || return 0
  if [ -f "$DUB/worker-exited" ]; then reg worker exited; fi
  if [ -f "$DUB/worker-some" ]; then
    grep -v '^worker ' "$ESTADO" > "$ESTADO.tmp.$$"; mv "$ESTADO.tmp.$$" "$ESTADO"
  fi
  return 0
}

case "${1:-}" in
  image)
    # Caso 9c: a imagem do WAHA feita na própria VPS está no disco e nunca veio
    # de registro — o `docker image inspect` real diz zero RepoDigests.
    case "$*" in *RepoDigests*waha-local*) printf '0\n' ;; esac
    exit 0 ;;
  info|ps|inspect|images|run|network|start|rm|volume|logs) exit 0 ;;
  buildx)
    # `docker buildx version`: o plugin existe, salvo no caso 7.
    if [ "${2:-}" = version ]; then [ -f "$DUB/sem-buildx" ] && exit 1; exit 0; fi
    # `docker buildx imagetools inspect` é a SONDA do registro: só responde
    # enquanto `$DUB/registro` existir — e, com ele de pé, só para as imagens
    # cuja publicação TERMINOU (`$DUB/voz-pronta` é o interruptor do caso 4).
    [ -f "$DUB/registro" ] || exit 1
    case "$*" in *elus360-voice-agent*) [ -f "$DUB/voz-pronta" ] || exit 1 ;; esac
    case "$*" in
      *" imagetools inspect --raw "*) printf '{"schemaVersion":2,"manifests":[{"platform":{"os":"linux","architecture":"amd64"}}]}'; exit 0 ;;
      *" imagetools inspect --format "*) printf 'linux/amd64\n'; exit 0 ;;
    esac
    exit 0 ;;
esac

if [ "${1:-}" = compose ]; then
  args="$*"
  case "$args" in
    *"docker-compose.build.yml"*)
      : > "$DUB/build-proibido"
      exit 99 ;;
    *" exec "*)
      printf 'healthy\n{"data":{"status":"healthy","version":"1.102.0","checks":{"supabase":{"status":"ok","latency_ms":12}}}}\n'
      exit 0 ;;
    *" pull"*)
      printf '%s %s\n' "${WAHA_IMAGE:-}" "${WAHA_PULL_POLICY:-}" >> "$DUB/waha-pull"
      if [ -f "$DUB/pull-ok" ]; then
        printf '1.102.0\n' >> "$DUB/imagens-locais"
        exit 0
      fi
      rm -f "$DUB/registro"
      exit 1 ;;
    *" stop "*)
      for s in app worker scheduler; do reg "$s" exited; done
      exit 0 ;;
    *" up "*)
      # A imagem pedida está no disco? O `.env` exportado diz qual é — e é
      # por isso que o rollback só funciona se voltar TAMBÉM as variáveis do
      # ambiente: o compose (e este dublê) preferem o ambiente ao `.env`.
      tag="${APP_IMAGE##*:}"
      if [ -n "$tag" ] && grep -qx "$tag" "$DUB/imagens-locais" 2>/dev/null; then
        for s in app worker scheduler caddy; do reg "$s" running; done
        queda_da_versao_nova
        exit 0
      fi
      for s in app worker scheduler; do reg "$s" created; done
      exit 1 ;;
    *" ps "*)
      cat "$ESTADO" 2>/dev/null
      exit 0 ;;
  esac
fi
exit 0
DUBLE

# `crontab` guarda a tabela num arquivo: o update.sh instala a linha do agente.
cat > "$WORK/bin/crontab" <<'STUB'
#!/usr/bin/env bash
[ "${1:-}" = "-l" ] && { [ -f "$FAKE_CRONTAB" ] && cat "$FAKE_CRONTAB"; exit 0; }
[ "${1:-}" = "-" ] && { cat > "$FAKE_CRONTAB"; exit 0; }
exit 0
STUB
# flock não existe no macOS e o kit depende dele; não está sob prova aqui.
cat > "$WORK/bin/flock" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
# curl: nenhuma saída deste arquivo toca a rede.
cat > "$WORK/bin/curl" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *api.github.com/repos/OARANHA/elus360/releases/tags/v1.102.0*)
    printf '{\n "tag_name":"v1.102.0",\n "draft":false,\n "prerelease":false,\n "published_at":"2026-11-07T00:00:00Z"\n}\n' ;;
  *api.github.com/repos/OARANHA/elus360/compare/main...v1.102.0*)
    printf '{\n "status":"behind"\n}\n' ;;
  *api.github.com/*) exit 90 ;;
  *ghcr.io/token*) printf '{"token":"fixture"}' ;;
  *ghcr.io/v2/*) printf 200 ;;
  *) printf '{"data":{}}\n200' ;;
esac
STUB
# `uname -m` responde x86_64: o _common.sh recusa update.sh fora de amd64/arm64,
# e o processador de quem roda a suíte não é o alvo de nenhuma destas provas.
cat > "$WORK/bin/uname" <<STUB
#!/usr/bin/env bash
[ "\$*" = "-m" ] && { printf 'x86_64\n'; exit 0; }
exec "$REAL_UNAME" "\$@"
STUB
# Git remoto sintético. Checkout de arquivos do repo temporário é real.
cat > "$WORK/bin/git" <<'STUB'
#!/usr/bin/env bash
args=("$@")
while [ "${args[0]:-}" = "-C" ]; do args=("${args[@]:2}"); done
case "${args[0]:-}" in
  ls-remote)
    case " ${args[*]} " in
      *" refs/tags/v1.102.0 "*)
        sha="$("$REAL_GIT" rev-parse --verify refs/tags/v1.102.0)" || exit 91
        printf '%s\trefs/tags/v1.102.0\n' "$sha" ;;
      *) exit 92 ;;
    esac ;;
  fetch)
    [ "${args[1]:-}" = "--tags" ] && [ "${args[2]:-}" = "--quiet" ] &&
      [ "${args[3]:-}" = origin ] || exit 93
    "$REAL_GIT" rev-parse --verify refs/tags/v1.102.0 >/dev/null || exit 94 ;;
  push|pull|clone|submodule) exit 95 ;;
  *) exec "$REAL_GIT" "$@" ;;
esac
STUB
chmod +x "$WORK/bin/docker" "$WORK/bin/crontab" "$WORK/bin/flock" "$WORK/bin/curl" "$WORK/bin/uname" "$WORK/bin/git"
export PATH="$WORK/bin:$PATH"

# ── Fixture ─────────────────────────────────────────────────────────────────
# Uma VPS que JÁ ESTÁ no ar, na 1.101.0, com as quatro imagens pinadas no .env —
# é o estado de quem clica em "Atualizar" na tela.
montar_instalacao() {  # montar_instalacao <raiz>
  local raiz="$1" proj="$1/deskcommcrm"
  mkdir -p "$proj/supabase"
  cp -RL "$RAIZ/hostgator-setup-kit" "$proj/"
  # O dublê do backup grava a marca SÓ se for executado — é como o caso 1 prova
  # que o preflight abortou antes do backup.
  case "$proj/hostgator-setup-kit/backup.sh" in
    "$RAIZ"/*) echo "recuso plantar o dublê dentro do repo"; exit 1 ;;
  esac
  cat > "$proj/hostgator-setup-kit/backup.sh" <<STUB
#!/usr/bin/env bash
printf 'zero=%s\n' "\$0" > "$raiz/marca-backup"
STUB
  chmod +x "$proj/hostgator-setup-kit/backup.sh"
  printf 'select 1;\n' > "$proj/supabase/baseline.sql"
  printf 'services:\n  app:\n    image: \${APP_IMAGE:-x}\n' > "$proj/docker-compose.prod.yml"
  # ELUS360 nunca usa overlay de build local.
  cat > "$proj/.env" <<ENV
APP_IMAGE=${NS}/elus360:1.101.0
APP_PULL_POLICY=missing
WORKER_IMAGE=${NS}/elus360-worker:1.101.0
WORKER_PULL_POLICY=missing
SCHEDULER_IMAGE=${NS}/elus360-scheduler:1.101.0
SCHEDULER_PULL_POLICY=missing
VOICE_AGENT_IMAGE=${NS}/elus360-voice-agent:1.101.0
VOICE_AGENT_PULL_POLICY=missing
WAHA_IMAGE=devlikeapro/waha:latest-2026.7.2
SUPABASE_DB_URL=postgresql://x/y
NEXT_PUBLIC_APP_URL=https://crm.exemplo.com.br
INTERNAL_SECRET=segredo
NUVEMSHOP_OAUTH_ENCRYPTION_KEY=chave
ENV
  chmod 600 "$proj/.env"
  (
    cd "$proj" || exit 1
    git init --quiet
    # Os casos 8* precisam de um arquivo que a versão alvo TROCA (versao.txt) e
    # de um que ela TRAZ e o topo não tem (so-na-versao.txt).
    printf 'alvo\n' > versao.txt
    printf 'nova\n' > so-na-versao.txt
    git add -A
    git commit --quiet -m "v1.102.0"
    git tag v1.102.0
    echo topo > topo.txt
    printf 'topo\n' > versao.txt
    git rm --quiet so-na-versao.txt
    git add -A
    git commit --quiet -m "topo da main"
    git remote add origin https://github.com/OARANHA/elus360.git
  ) >/dev/null 2>&1
}

# O estado da "VPS" entre casos: registro alcançável, 1.101.0 no disco, tudo no ar.
preparar_vps() {
  : > "$DOCKER_LOG"
  : > "$DUB/estado.txt"
  local s
  for s in app worker scheduler caddy; do printf '%s running\n' "$s" >> "$DUB/estado.txt"; done
  printf '1.101.0\n' > "$DUB/imagens-locais"
  : > "$DUB/registro"                          # o registro está alcançável
  : > "$DUB/voz-pronta"                        # e as QUATRO imagens publicadas
  rm -f "$DUB/worker-exited" "$DUB/worker-some" "$DUB/trava" "$DUB/sem-buildx" "$DUB/pull-ok" "$DUB/build-proibido"
}

# rodar_update <raiz> <saída> [VAR=valor ...] → status em RC
# Invocação RELATIVA de propósito, e `< /dev/null` para não travar num `read -p`.
rodar_update() {
  local raiz="$1" saida="$2"; shift 2
  RC=0
  ( cd "$raiz" && env "$@" bash deskcommcrm/hostgator-setup-kit/update.sh \
      --to v1.102.0 --force ) > "$saida" 2>&1 < /dev/null || RC=$?
}

fora_do_ar() { grep -cE ' (created|exited)$' "$DUB/estado.txt" 2>/dev/null || true; }

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 1 — preflight falho: recusa ANTES de parar qualquer coisa"
preparar_vps
rm -f "$DUB/registro"                      # registro/DNS inacessível
R1="$WORK/caso1"; mkdir -p "$R1"; montar_instalacao "$R1"
OUT1="$WORK/saida1.txt"
rodar_update "$R1" "$OUT1"; RC1="$RC"
DIAG1="$R1/deskcommcrm/.deskcomm-update-diagnostico.log"

if [ "$RC1" -eq 3 ]; then
  ok "o update RECUSOU sem começar (RC 3 — o agente não tenta desfazer)"
else
  nao "recusa antes de tudo" "RC 3" "RC $RC1"
fi
if grep -q 'ELUS_DISTRIBUTION_NO_GO.*imagens' "$OUT1"; then
  ok "motivo menciona as quatro imagens, sem iniciar atualização"
else
  nao "motivo da recusa" "ELUS_DISTRIBUTION_NO_GO em imagens" "$(tail -3 "$OUT1" | tr '\n' ' ')"
fi
if grep -qi 'tag ainda sem nenhuma imagem publicada' "$OUT1" && grep -qi 'alguns minutos' "$OUT1"; then
  ok "e nomeia também tag sem imagens publicadas, orientando tentar de novo em alguns minutos (#7493)"
else
  nao "motivo ambíguo (#7493)" "citar tag sem imagens publicadas e tentar em alguns minutos" "$(tail -3 "$OUT1" | tr '\n' ' ')"
fi
if [ ! -f "$R1/marca-backup" ]; then
  ok "o backup NUNCA rodou (a recusa veio antes dele)"
else
  nao "backup não iniciado" "marca-backup ausente" "marca-backup foi criada"
fi
if grep -qE ' stop | up -d| rm -f' "$DOCKER_LOG"; then
  nao "nenhum serviço foi parado/recriado" "sem stop/up/rm no log do docker" \
      "$(grep -E ' stop | up -d| rm -f' "$DOCKER_LOG" | head -2 | tr '\n' ';')"
else
  ok "nenhum serviço foi parado, recriado ou removido"
fi
if grep -q "^APP_IMAGE=$NS/elus360:1.101.0$" "$R1/deskcommcrm/.env"; then
  ok "o .env segue apontando para a versão de antes (1.101.0)"
else
  nao ".env intocado" "APP_IMAGE=:1.101.0" "$(grep '^APP_IMAGE=' "$R1/deskcommcrm/.env")"
fi
# A origem/release/OCI é validada ANTES do trap que escreveria diagnóstico.
# Criar rastro de 'atualização iniciada' em recusa read-only seria falso.
if [ ! -e "$DIAG1" ]; then
  ok "recusa de release/OCI sem criar estado de atualização"
else
  nao "sem diagnóstico de atualização iniciada" "arquivo ausente" "arquivo criado"
fi

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 2 — registro cai NO MEIO do update: sem build local e sem serviço morto"
preparar_vps
R2="$WORK/caso2"; mkdir -p "$R2"; montar_instalacao "$R2"
OUT2="$WORK/saida2.txt"
rodar_update "$R2" "$OUT2"; RC2="$RC"
DIAG2="$R2/deskcommcrm/.deskcomm-update-diagnostico.log"

if [ "$RC2" -eq 3 ]; then
  ok "o update recusou antes da manutenção (RC 3)"
else
  nao "recusa antes da manutenção" "RC 3" "RC $RC2"
fi
if grep -qE ' stop | up -d| rm -f' "$DOCKER_LOG"; then
  nao "nenhum serviço parado ou recriado após pull incompleto" "sem stop/up/rm" "$(grep -E ' stop | up -d| rm -f' "$DOCKER_LOG" | head -2)"
else
  ok "pull incompleto preserva os serviços em execução"
fi
if grep -q 'docker-compose.build.yml' "$DOCKER_LOG"; then
  nao "NÃO dispara build local quando o registro não responde" \
      "sem '-f docker-compose.build.yml'" \
      "$(grep 'docker-compose.build.yml' "$DOCKER_LOG" | head -1)"
else
  ok "o build local NÃO foi disparado (o registro não respondia)"
fi
if grep -qE ' (created|exited)$' "$DUB/estado.txt"; then
  nao "nenhum serviço em Created/Exited" "tudo running" \
      "$(grep -E ' (created|exited)$' "$DUB/estado.txt" | tr '\n' ' ')"
else
  ok "NENHUM serviço saiu em Created/Exited — a atualização não parou o CRM"
fi
for chave in APP WORKER SCHEDULER VOICE_AGENT; do
  if grep -q "^${chave}_IMAGE=$NS/.*:1.101.0$" "$R2/deskcommcrm/.env"; then
    ok "o pin ${chave}_IMAGE voltou para a versão anterior (1.101.0)"
  else
    nao "rollback do pin ${chave}_IMAGE" "…:1.101.0" \
        "$(grep "^${chave}_IMAGE=" "$R2/deskcommcrm/.env" 2>/dev/null)"
  fi
done
if [ -f "$DIAG2" ] && grep -qiE 'falha|RC 1|saída: 1' "$DIAG2"; then
  ok "diagnóstico persistido e legível, com o desfecho da falha"
else
  nao "diagnóstico da falha" "arquivo com status de falha" \
      "$(tail -4 "$DIAG2" 2>/dev/null | tr '\n' ' ')"
fi
if grep -q 'ELUS_DISTRIBUTION_NO_GO: pull incompleto' "$OUT2"; then
  ok "a saída explica que pull incompleto não autoriza build local"
else
  nao "explicação na saída" "NO-GO explícito do pull" \
      "$(tail -3 "$OUT2" | tr '\n' ' ')"
fi

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 3 — imagens oficiais completas: o pull atualiza SEM build"
preparar_vps
: > "$DUB/pull-ok"
R3="$WORK/caso3"; mkdir -p "$R3"; montar_instalacao "$R3"
OUT3="$WORK/saida3.txt"
# Override hostil: mesmo explicitamente solicitado, o ELUS360 não constrói.
rodar_update "$R3" "$OUT3" DESKCOMM_BUILD_LOCAL=1; RC3="$RC"
DIAG3="$R3/deskcommcrm/.deskcomm-update-diagnostico.log"
if [ "$RC3" -eq 0 ] && grep -q 'Atualização concluída' "$OUT3"; then
  ok "release oficial com pull conclui sem precisar de build local"
else
  nao "atualização por imagem" "RC=0 e Atualização concluída" "RC=$RC3"
fi
if grep -q 'docker-compose.build.yml' "$DOCKER_LOG" || [ -e "$DUB/build-proibido" ]; then
  nao "sem construção local" "nenhum build Docker" "$(grep -m1 docker-compose.build.yml "$DOCKER_LOG")"
else
  ok "DESKCOMM_BUILD_LOCAL=1 não contorna a proibição de build"
fi
if grep -qE ' (created|exited)$' "$DUB/estado.txt"; then
  nao "serviços disponíveis" "nenhum created/exited" "$(cat "$DUB/estado.txt")"
else
  ok "app, worker, scheduler e proxy saíram saudáveis"
fi
if grep -q "^APP_IMAGE=$NS/elus360:1.102.0$" "$R3/deskcommcrm/.env"; then
  ok "nova tag imutável ELUS360 pinada no .env"
else
  nao "pin da release" "app 1.102.0" "$(grep '^APP_IMAGE=' "$R3/deskcommcrm/.env")"
fi
PULL_LINHA="$(grep -nE ' pull( |$)' "$DOCKER_LOG" | head -1 | cut -d: -f1)"
STOP_LINHA="$(grep -nE ' stop( |$)' "$DOCKER_LOG" | head -1 | cut -d: -f1)"
if [ -n "$PULL_LINHA" ] && [ -n "$STOP_LINHA" ] && [ "$PULL_LINHA" -lt "$STOP_LINHA" ]; then
  ok "download da release antecedeu a parada do CRM"
else
  nao "ordem download/parada" "pull antes de stop" "pull=$PULL_LINHA stop=$STOP_LINHA"
fi
if [ -f "$DIAG3" ] && grep -qiE 'concluído|sucesso' "$DIAG3"; then
  ok "sucesso deixou diagnóstico persistido"
else
  nao "diagnóstico positivo" "status concluído" "$(tail -4 "$DIAG3" 2>/dev/null | tr '\n' ' ')"
fi

# Controle dos casos 9b/9c: tag com número de versão não é perguntada de novo.
if [ "$(head -1 "$DUB/waha-pull" 2>/dev/null)" = "devlikeapro/waha:latest-2026.11.1 missing" ]; then
  ok "WAHA de tag fixa desce com missing (o pin que já está no disco não é baixado de novo)"
else
  nao "WAHA fixo com missing" "devlikeapro/waha:latest-2026.11.1 missing" "$(head -1 "$DUB/waha-pull" 2>/dev/null || echo 'nenhum pull')"
fi

# O WAHA feito na própria VPS (`WAHA_IMAGE=waha-local:…`) é o outro defeito da
# #5580: sem `pull_policy`, o `docker compose pull` tentava buscá-lo num registro
# onde ele não existe e falhava em TODA atualização. O comportamento do Compose
# com `missing` foi medido à parte (v5.5.1: "Skipped Image is already present
# locally", rc 0); aqui se vigia que a chave continua no serviço.
WAHA_BLOCO="$(awk '/^  waha:$/{f=1; next} f && /^  [a-z]/{exit} f' "$RAIZ/docker-compose.prod.yml")"
if printf '%s\n' "$WAHA_BLOCO" | grep -qE '^    pull_policy: \$\{WAHA_PULL_POLICY:-missing\}$'; then
  ok "o serviço waha declara pull_policy missing (imagem local não derruba o pull)"
else
  nao "pull_policy do waha" 'pull_policy: ${WAHA_PULL_POLICY:-missing}' "$(printf '%s\n' "$WAHA_BLOCO" | grep pull_policy || echo ausente)"
fi

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 3b — nem override autoriza build com registro indisponível"
preparar_vps
rm -f "$DUB/registro"
R3B="$WORK/caso3b"; mkdir -p "$R3B"; montar_instalacao "$R3B"
OUT3B="$WORK/saida3b.txt"
rodar_update "$R3B" "$OUT3B" DESKCOMM_BUILD_LOCAL=1; RC3B="$RC"
if [ "$RC3B" -eq 3 ] && [ ! -f "$R3B/marca-backup" ]; then
  ok "override recusado antes de backup, checkout e banco (RC=3)"
else
  nao "override proibido" "RC 3 sem backup" "RC $RC3B"
fi
if grep -q 'docker-compose.build.yml' "$DOCKER_LOG" || [ -e "$DUB/build-proibido" ]; then
  nao "construção proibida" "nenhum build" "houve tentativa de build"
else
  ok "registro fora não desencadeou build nem com override"
fi
if grep -qE ' (created|exited)$' "$DUB/estado.txt"; then
  nao "serviços preservados na recusa" "todos running" "$(cat "$DUB/estado.txt")"
else
  ok "serviços atuais intactos na recusa"
fi

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 5 — critério 6: app saudável com outro serviço fora do ar VOLTA a versão"
# O app responde, mas o worker da versão nova caiu (`exited`) ou nem apareceu
# no `ps`. A atualização não pode fechar como sucesso: tem de sair com falha e
# devolver os pins. O controle com tudo `running` é o caso 3, que conclui.
for jeito in exited some; do
  preparar_vps
  : > "$DUB/worker-$jeito"
  : > "$DUB/pull-ok"
  R5="$WORK/caso5-$jeito"; mkdir -p "$R5"; montar_instalacao "$R5"
  OUT5="$WORK/saida5-$jeito.txt"
  rodar_update "$R5" "$OUT5"; RC5="$RC"
  if [ "$RC5" -ne 0 ] && grep -q 'NÃO subiram: worker' "$OUT5"; then
    ok "worker $jeito: a atualização FALHOU e nomeou o worker (RC $RC5)"
  else
    nao "worker $jeito acusado" "RC≠0 e 'NÃO subiram: worker'" "RC $RC5; $(tail -2 "$OUT5" | tr '\n' ' ')"
  fi
  if grep -q "^APP_IMAGE=$NS/elus360:1.101.0$" "$R5/deskcommcrm/.env" \
     && grep -q "^WORKER_IMAGE=$NS/elus360-worker:1.101.0$" "$R5/deskcommcrm/.env"; then
    ok "worker $jeito: os pins voltaram para a versão anterior (1.101.0)"
  else
    nao "worker $jeito: pins de volta" "…:1.101.0" "$(grep -E '^(APP|WORKER)_IMAGE=' "$R5/deskcommcrm/.env" | tr '\n' ' ')"
  fi
done

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 4 — critério 1: release com imagem faltando NÃO é oferecida"
# shellcheck disable=SC1091
. "$RAIZ/hostgator-setup-kit/_common.sh"
set +e
preparar_vps
v="$(veredito_das_imagens_da_release 1.102.0)"
if [ "$v" = "prontas" ]; then ok "as quatro prontas: a release pode ser anunciada"
else nao "as quatro prontas" "prontas" "$v"; fi

rm -f "$DUB/voz-pronta"
v="$(veredito_das_imagens_da_release 1.102.0)"
if [ "$v" = "incompleta" ]; then ok "voz sem publicar: a release está INCOMPLETA e não se oferece"
else nao "release incompleta" "incompleta" "$v"; fi
v="$(veredito_das_imagens_da_release v1.102.0)"
if [ "$v" = "incompleta" ]; then ok "e o 'v' da tag não confunde a sonda"
else nao "sonda com o v da tag" "incompleta" "$v"; fi

rm -f "$DUB/registro"
v="$(veredito_das_imagens_da_release 1.102.0)"
if [ "$v" = "indisponivel" ]; then
  ok "CONTROLE: registro fora → indisponível, que é o estado que NÃO cala o agente"
else nao "registro fora" "indisponivel" "$v"; fi

AGENTE="$(cat "$RAIZ/hostgator-setup-kit/agent.sh")"
case "$AGENTE" in
  *veredito_das_imagens_da_release*) ok "o agent.sh consulta as QUATRO imagens antes de anunciar" ;;
  *) nao "agent.sh consulta as quatro" "chamada a veredito_das_imagens_da_release" "ausente" ;;
esac
case "$AGENTE" in
  *'= "incompleta"'*) ok "e só cala quando há imagem FALTANDO (incompleta)" ;;
  *) nao "silencia em incompleta" 'teste contra "incompleta"' "ausente" ;;
esac

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 6 — Docker travado: a conferência e o diagnóstico têm PRAZO"
# O diagnóstico roda no gatilho de saída, inclusive quando o preflight recusou
# porque o Docker não respondeu: sem prazo no `ps`, a atualização nunca
# terminaria. O `timeout` daqui encurta qualquer prazo para 2s (e existe no
# macOS, que não tem um), para a prova não custar 30s por chamada.
mkdir -p "$WORK/bin-prazo"
cat > "$WORK/bin-prazo/timeout" <<'STUB'
#!/usr/bin/env bash
shift
"$@" & p=$!
( sleep 2; kill -TERM "$p" ) >/dev/null 2>&1 & k=$!
wait "$p"; rc=$?
kill "$k" 2>/dev/null
exit "$rc"
STUB
chmod +x "$WORK/bin-prazo/timeout"
PATH_ANTES="$PATH"; PATH="$WORK/bin-prazo:$PATH"
preparar_vps
: > "$DUB/trava"
inicio=$SECONDS; fora6="$(servicos_fora_do_ar)"; dur=$((SECONDS - inicio))
if [ "$dur" -lt 10 ] && [ -z "$fora6" ]; then
  ok "servicos_fora_do_ar volta em ${dur}s com o Docker travado, e 'não sei' não acusa ninguém"
else
  nao "conferência com prazo" "menos de 10s e lista vazia" "${dur}s, lista '$fora6'"
fi
DIAGNOSTICO_ARQUIVO="$WORK/diag6.log"
inicio=$SECONDS; diagnostico_de_atualizacao 3; dur=$((SECONDS - inicio))
if [ "$dur" -lt 10 ] && grep -q 'não respondeu' "$DIAGNOSTICO_ARQUIVO" 2>/dev/null; then
  ok "o diagnóstico volta em ${dur}s e escreve que o Docker não respondeu"
else
  nao "diagnóstico com prazo" "menos de 10s e 'não respondeu' no arquivo" "${dur}s; $(tail -2 "$DIAGNOSTICO_ARQUIVO" 2>/dev/null | tr '\n' ' ')"
fi
rm -f "$DUB/trava"
PATH="$PATH_ANTES"

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 7 — sem o plugin buildx, o motivo diz buildx, não DNS"
preparar_vps
: > "$DUB/sem-buildx"
motivo7="$(preflight_atualizacao 1.102.0)"; rc7=$?
if [ "$rc7" -ne 0 ] && printf '%s' "$motivo7" | grep -q 'buildx' \
   && ! printf '%s' "$motivo7" | grep -q 'DNS'; then
  ok "recusa nomeando o plugin buildx ausente"
else
  nao "motivo do buildx ausente" "rc≠0 citando buildx e não DNS" "rc $rc7: $motivo7"
fi

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 7b — a remediação manda instalar o pacote que ESTA VPS tem (#2754)"
# Defeito medido: o motivo mandava instalar `docker-buildx-plugin`, que é o
# nome do repositório oficial do Docker — numa VPS Ubuntu com Docker do
# repositório do Ubuntu o `apt-get install` devolve "E: Não é possível
# encontrar o pacote". O nome certo sai do cache LOCAL do apt, então os dois
# dublês do `apt-cache` decidem qual nome a "VPS" tem, sem rede nenhuma.
mkdir -p "$WORK/bin-apt-ubuntu" "$WORK/bin-apt-repo-docker" "$WORK/bin-apt-vazio" \
         "$WORK/bin-apt-ambos"
cat > "$WORK/bin-apt-ubuntu/apt-cache" <<'STUB'
#!/usr/bin/env bash
# Ubuntu: o plugin existe como `docker-buildx` (#2754)
[ "${1:-}" = show ] || exit 2
case "${2:-}" in docker-buildx) exit 0 ;; *) exit 100 ;; esac
STUB
cat > "$WORK/bin-apt-repo-docker/apt-cache" <<'STUB'
#!/usr/bin/env bash
# Repo oficial do Docker habilitado: lá o nome é `docker-buildx-plugin`
[ "${1:-}" = show ] || exit 2
case "${2:-}" in docker-buildx-plugin) exit 0 ;; *) exit 100 ;; esac
STUB
cat > "$WORK/bin-apt-vazio/apt-cache" <<'STUB'
#!/usr/bin/env bash
# Sem nenhum dos dois nomes no índice: o motivo tem de citar os DOIS
[ "${1:-}" = show ] || exit 2
exit 100
STUB
cat > "$WORK/bin-apt-ambos/apt-cache" <<'STUB'
#!/usr/bin/env bash
# docker-ce (repo do Docker) + universe do Ubuntu: os DOIS nomes no índice.
# O `docker-buildx` do Ubuntu depende de docker.io, que conflita com docker-ce.
[ "${1:-}" = show ] || exit 2
case "${2:-}" in docker-buildx|docker-buildx-plugin) exit 0 ;; *) exit 100 ;; esac
STUB
chmod +x "$WORK/bin-apt-ubuntu/apt-cache" "$WORK/bin-apt-repo-docker/apt-cache" \
         "$WORK/bin-apt-vazio/apt-cache" "$WORK/bin-apt-ambos/apt-cache"
PATH_ANTES7="$PATH"

PATH="$WORK/bin-apt-ubuntu:$PATH"
motivo7b="$(preflight_atualizacao 1.102.0)"; rc7b=$?
PATH="$PATH_ANTES7"
if [ "$rc7b" -ne 0 ] && printf '%s' "$motivo7b" | grep -qE 'Instale o pacote docker-buildx\.( |$)'; then
  ok "com o pacote do Ubuntu no cache, manda instalar docker-buildx"
else
  nao "pacote do Ubuntu" "rc≠0 com 'Instale o pacote docker-buildx. '" "rc $rc7b: $motivo7b"
fi
if ! printf '%s' "$motivo7b" | grep -q 'docker-buildx-plugin'; then
  ok "e NÃO manda instalar docker-buildx-plugin, que o apt desta VPS não tem"
else
  nao "sem o nome do repo Docker" "sem 'docker-buildx-plugin' na remediação" "$motivo7b"
fi

PATH="$WORK/bin-apt-repo-docker:$PATH"
motivo7c="$(preflight_atualizacao 1.102.0)"; rc7c=$?
PATH="$PATH_ANTES7"
if [ "$rc7c" -ne 0 ] && printf '%s' "$motivo7c" | grep -qE 'Instale o pacote docker-buildx-plugin\.( |$)'; then
  ok "com o repo do Docker habilitado, manda instalar docker-buildx-plugin"
else
  nao "pacote do repo Docker" "rc≠0 com 'Instale o pacote docker-buildx-plugin. '" "rc $rc7c: $motivo7c"
fi

PATH="$WORK/bin-apt-ambos:$PATH"
motivo7e="$(preflight_atualizacao 1.102.0)"; rc7e=$?
PATH="$PATH_ANTES7"
if [ "$rc7e" -ne 0 ] && printf '%s' "$motivo7e" | grep -qE 'Instale o pacote docker-buildx-plugin\.( |$)'; then
  ok "com os dois nomes no índice (docker-ce + universe), manda instalar docker-buildx-plugin"
else
  nao "dois nomes no índice" "rc≠0 com 'Instale o pacote docker-buildx-plugin. '" "rc $rc7e: $motivo7e"
fi

PATH="$WORK/bin-apt-vazio:$PATH"
motivo7d="$(preflight_atualizacao 1.102.0)"; rc7d=$?
PATH="$PATH_ANTES7"
# O 'docker-buildx' tem de aparecer SOZINHO (o 'docker-buildx-plugin' já
# o contém como prefixo — um grep solto passaria com um nome só).
if [ "$rc7d" -ne 0 ] && printf '%s' "$motivo7d" | grep -qE 'docker-buildx[^-]' \
   && printf '%s' "$motivo7d" | grep -q 'docker-buildx-plugin'; then
  ok "sem os nomes no índice, cita os DOIS nomes em vez de adivinhar"
else
  nao "sem índice do apt" "rc≠0 citando os dois nomes" "rc $rc7d: $motivo7d"
fi

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 8 — árvore suja: recusa ANTES do backup, nomeando o arquivo"
# Defeito medido numa VPS real em 15/10/2026: quem clicou em "Atualizar" na tela
# passou o preflight, teve o backup inteiro feito (banco + sessões do WhatsApp +
# 403 MB de anexos) e só então parou em "Your local changes to the following
# files would be overwritten by checkout: hostgator-setup-kit/install.sh", sem
# dizer o que fazer com o arquivo. O preflight é o lugar da pergunta "dá para
# atualizar?" — e a resposta era não.
preparar_vps
R8="$WORK/caso8"; mkdir -p "$R8"; montar_instalacao "$R8"
# `topo.txt` existe no topo e NÃO existe na v1.102.0: é um dos arquivos que a troca
# de versão mexe, e é por ele que o `git checkout` recusaria (medido: o git
# recusa exatamente nos arquivos que `git diff HEAD <tag>` lista).
printf 'ajuste local de quem opera\n' >> "$R8/deskcommcrm/topo.txt"
OUT8="$WORK/saida8.txt"
rodar_update "$R8" "$OUT8"; RC8="$RC"

if [ "$RC8" -eq 3 ]; then
  ok "o update RECUSOU sem começar (RC 3 — o agente não tenta desfazer)"
else
  nao "recusa em árvore suja" "RC 3" "RC $RC8"
fi
# Na MENSAGEM DO KIT (a linha "Motivo:"), não no erro cru do git: o erro cru
# também nomeia o arquivo, e é ele que o dono via quando a recusa vinha tarde.
if grep -q 'Motivo:.*topo\.txt' "$OUT8"; then
  ok "e o motivo NOMEIA o arquivo alterado (não é um 'parece haver')"
else
  nao "motivo nomeia o arquivo" "topo.txt na mensagem" "$(tail -3 "$OUT8" | tr '\n' ' ')"
fi
if [ ! -f "$R8/marca-backup" ]; then
  ok "o backup NUNCA rodou (a recusa veio antes dele)"
else
  nao "backup não iniciado" "marca-backup ausente" "marca-backup foi criada"
fi
if grep -qE ' stop | up -d| rm -f' "$DOCKER_LOG"; then
  nao "nenhum serviço foi parado/recriado" "sem stop/up/rm no log do docker" \
      "$(grep -E ' stop | up -d| rm -f' "$DOCKER_LOG" | head -2 | tr '\n' ';')"
else
  ok "nenhum serviço foi parado, recriado ou removido"
fi

# A frase da moldura do update.sh ("nada foi parado") sai UMA vez: o motivo
# repetia "Nada foi parado nem baixado" logo abaixo dela.
n8="$(grep -ci 'nada foi parado' "$OUT8")"
if [ "$n8" -eq 1 ]; then
  ok "'nada foi parado' aparece uma vez só na tela"
else
  nao "frase sem repetição" "1 ocorrência de 'nada foi parado'" "$n8"
fi

# ════════════════════════════════════════════════════════════════════════════
echo "── caso 8b — CONTROLE: alteração local que a versão alvo NÃO troca não trava"
# O par do caso 8 isola a variável: mesma instalação, mesma sujeira, arquivo
# outro. `hostgator-setup-kit/install.sh` é IDÊNTICO na 1.101.0 (HEAD) e na 1.102.0
# (a tag), e é isso que o git mede antes de recusar um checkout — então este
# update tem de SEGUIR. Sem este controle, um preflight que recusasse por
# qualquer arquivo alterado passaria no caso 8 e travaria quem só editou um
# arquivo que a versão nova nem toca.
preparar_vps
: > "$DUB/pull-ok"
R8B="$WORK/caso8b"; mkdir -p "$R8B"; montar_instalacao "$R8B"
printf '# ajuste local de quem opera\n' >> "$R8B/deskcommcrm/hostgator-setup-kit/install.sh"
OUT8B="$WORK/saida8b.txt"
rodar_update "$R8B" "$OUT8B"; RC8B="$RC"

if [ "$RC8B" -eq 0 ] && grep -q 'Atualização concluída' "$OUT8B"; then
  ok "a atualização SEGUIU e fechou no ar (RC 0, 'Atualização concluída')"
else
  nao "árvore suja irrelevante não trava" "RC 0 com a frase final" "RC $RC8B: $(tail -3 "$OUT8B" | tr '\n' ' ')"
fi
if grep -qE ' (created|exited)$' "$DUB/estado.txt"; then
  nao "todos os serviços de pé" "sem created/exited" \
      "$(grep -E ' (created|exited)$' "$DUB/estado.txt" | tr '\n' ' ')"
else
  ok "app, worker, scheduler e proxy saíram SAUDÁVEIS"
fi

# ════════════════════════════════════════════════════════════════════════════
# Casos 8c–8g: a régua do preflight é a MESMA do checkout (doc 144). A régua do
# #2932 divergia em três casos medidos; cada um vira caso aqui, e cada um fica
# vermelho com a régua antiga de volta (sabotagem conferida ao escrever).
#
# segue_8 <nome> <descrição> <preparo>: o update tem de SEGUIR e fechar no ar.
segue_8() {
  local nome="$1" desc="$2" preparo="$3" r out
  preparar_vps
  : > "$DUB/pull-ok"
  r="$WORK/caso$nome"; mkdir -p "$r"; montar_instalacao "$r"
  ( cd "$r/deskcommcrm" && eval "$preparo" ) >/dev/null 2>&1
  out="$WORK/saida$nome.txt"
  rodar_update "$r" "$out"
  if [ "$RC" -eq 0 ] && grep -q 'Atualização concluída' "$out"; then
    ok "$desc: a atualização SEGUIU e fechou no ar"
  else
    nao "$desc" "RC 0 com 'Atualização concluída'" "RC $RC: $(grep -m1 'Motivo:' "$out" || tail -3 "$out" | tr '\n' ' ')"
  fi
}
# recusa_8 <nome> <descrição> <preparo> <regex...>: RC 3 antes do backup, e a
# linha "Motivo:" do kit casa com CADA regex.
recusa_8() {
  local nome="$1" desc="$2" preparo="$3" r out padrao; shift 3
  preparar_vps
  r="$WORK/caso$nome"; mkdir -p "$r"; montar_instalacao "$r"
  ( cd "$r/deskcommcrm" && eval "$preparo" ) >/dev/null 2>&1
  out="$WORK/saida$nome.txt"
  rodar_update "$r" "$out"
  if [ "$RC" -eq 3 ] && [ ! -f "$r/marca-backup" ]; then
    ok "$desc: recusou ANTES do backup (RC 3)"
  else
    nao "$desc" "RC 3 sem marca-backup" "RC $RC, backup $( [ -f "$r/marca-backup" ] && echo rodou || echo 'não rodou')"
  fi
  for padrao in "$@"; do
    if grep -q "Motivo:.*$padrao" "$out"; then
      ok "$desc: a mensagem do kit diz '$padrao'"
    else
      nao "$desc" "'$padrao' na linha Motivo:" "$(grep -m1 'Motivo:' "$out" || tail -3 "$out" | tr '\n' ' ')"
    fi
  done
}

echo "── caso 8c — arquivo APAGADO na VPS que a versão nova troca: segue"
segue_8 8c "apagado sem git rm" 'rm versao.txt'

echo "── caso 8d — alteração no índice IGUAL ao arquivo da versão nova: segue"
segue_8 8d "staged igual ao alvo" 'printf "alvo\n" > versao.txt && git add versao.txt'

echo "── caso 8e — só a data mudou (mtime) num arquivo que a versão troca: segue"
segue_8 8e "mtime-only" 'touch -t 202001010000 versao.txt'

echo "── caso 8f — arquivo FORA do git que a versão nova traz: recusa antes do backup"
recusa_8 8f "untracked sobrescrito" 'printf "meu\n" > so-na-versao.txt' \
  'so-na-versao\.txt' 'fora do git' 'Mova-os'

echo "── caso 8g — vários: a mensagem nomeia TODOS, não só o primeiro"
recusa_8 8g "vários de uma vez" \
  'echo x >> topo.txt && echo x >> versao.txt && printf "meu\n" > so-na-versao.txt' \
  'topo\.txt' ' versao\.txt' 'so-na-versao\.txt' 'git checkout HEAD -- '

printf '\n'
if [ "$falhas" -eq 0 ]; then echo "TUDO VERDE"; exit 0; fi
echo "$falhas caso(s) vermelho(s)"
# Diagnóstico apenas de mensagens emitidas pelo updater; não imprimir .env,
# conexão SQL, tokens, credenciais ou todo o log Docker.
for output in "$WORK"/saida*.txt; do
  [ -f "$output" ] || continue
  echo "--- $(basename "$output") ---"
  grep -E 'ELUS_DISTRIBUTION_NO_GO|preflight|Atualização concluída|Não consegui|ERRO|Aviso|rollback|versão anterior|Motivo:|mock git|imagem publicada|APP_IMAGE' "$output" | tail -n 12 || true
done
exit 1
