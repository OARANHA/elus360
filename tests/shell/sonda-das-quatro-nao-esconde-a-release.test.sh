#!/usr/bin/env bash
# Prova de `veredito_das_imagens_da_release` em `_common.sh`: a sonda das QUATRO
# imagens só esconde a release quando a ausência é PROVADA — falha de sonda
# (timeout, 429, rede) não pode virar "não há atualização".
#
#   bash tests/shell/sonda-das-quatro-nao-esconde-a-release.test.sh
#
# ── O defeito que ele guarda ────────────────────────────────────────────────
#
# Caso real (2026-11-12): a `v1.109.0` saiu, as QUATRO imagens estavam no GHCR e
# o `agent.sh` zerou a tag no batimento — o campo que libera o botão
# (`latest_version`) chegou vazio na tela, com `compare_failed=false`. Como nada
# era registrado, não havia como saber que o motivo era a sonda.
#
# `com_prazo 20` transforma timeout em "esta imagem não existe"; sem o controle
# pela tag instalada, UMA falha entre QUATRO escondia a release por 5 minutos —
# e, se o registro estivesse fora, para sempre.
#
# Nada aqui toca a rede: `docker` é um shim local que responde a uma lista.
set -uo pipefail

KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../hostgator-setup-kit" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAILS=0
check() {  # check <descrição> <comando...>
  if "${@:2}"; then printf '  ✓ %s\n' "$1"; else printf '  ✗ %s\n' "$1"; FAILS=$((FAILS + 1)); fi
}

# ── O shim: `docker buildx imagetools inspect <img:tag>` ────────────────────
# Sai 0 só para as referências listadas em $EXISTEM; qualquer outra sai 1, que é
# o mesmo que o `imagetools` faz para tag inexistente E para registro fora.
mkdir -p "$WORK/bin"
cat > "$WORK/bin/docker" <<'SHIM'
#!/usr/bin/env bash
[ "$#" -ge 4 ] && [ "$1 $2 $3" = 'buildx imagetools inspect' ] || exit 90
ref="${!#}"
case " ${EXISTEM:-} " in *" $ref "*) ;; *) exit 1 ;; esac
arch=amd64
[ "$ref" != "${OCI_INCOMPATIVEL:-}" ] || arch=arm64
case "${4:-}" in
  --raw) printf '{"schemaVersion":2,"manifests":[{"platform":{"os":"linux","architecture":"%s"}}]}' "$arch" ;;
  --format) printf 'linux/%s\n' "$arch" ;;
  *) [ "$#" -eq 4 ] || exit 90 ;;
esac
SHIM
# O alvo sob prova é Linux AMD64, independente do host da suíte.
REAL_UNAME="$(command -v uname)"
cat > "$WORK/bin/uname" <<SHIM
#!/usr/bin/env bash
case "\${1:-}" in -s) echo Linux ;; -m) echo x86_64 ;; *) exec "$REAL_UNAME" "\$@" ;; esac
SHIM
chmod +x "$WORK/bin/docker" "$WORK/bin/uname"

# O namespace vem de `_common.sh` (fonte única): escrevê-lo à mão aqui deixaria a
# catraca de `tests/unit/namespace-das-imagens.test.ts` vermelha — e, pior, um
# namespace errado ficaria verde nos dois lugares.
read -r APP WORKER SCHED VOZ <<<"$(bash -c 'source "$0/_common.sh" >/dev/null 2>&1; printf "%s %s %s %s" "$IMG_APP" "$IMG_WORKER" "$IMG_SCHEDULER" "$IMG_VOICE_AGENT"' "$KIT_DIR")"
[ -n "$APP" ] && [ -n "$WORKER" ] && [ -n "$SCHED" ] && [ -n "$VOZ" ] || exit 1

veredito() {  # veredito <referências que existem> <alvo> [instalada]
  PATH="$WORK/bin:$PATH" EXISTEM="$1" OCI_INCOMPATIVEL="${4:-}" bash -c '
    source "$0/_common.sh" >/dev/null 2>&1
    veredito_das_imagens_da_release "$1" "${2:-}"
    printf "|%s" "${IMAGENS_SEM_RESPOSTA# }"
  ' "$KIT_DIR" "$2" "${3:-}"
}

echo '── 1. As quatro publicadas: a release é oferecida'
R="$(veredito "$APP:1.109.0 $WORKER:1.109.0 $SCHED:1.109.0 $VOZ:1.109.0" 1.109.0 1.108.0)"
check 'veredito é "prontas"' test "${R%%|*}" = "prontas"
check 'nada é listado como sem resposta' test -z "${R#*|}"

echo '── 2. Uma imagem realmente ausente (a instalada responde): esconde e diz qual'
R="$(veredito "$APP:1.109.0 $SCHED:1.109.0 $VOZ:1.109.0 $WORKER:1.108.0" 1.109.0 1.108.0)"
check 'veredito é "incompleta"' test "${R%%|*}" = "incompleta"
check 'o log sabe qual imagem faltou' grep -qF "${WORKER##*/}:ausente" <<<"$R"

echo '── 3. Registro fora (nem a instalada responde): NÃO esconde a release'
R="$(veredito "" 1.109.0 1.108.0)"
check 'veredito é "indisponivel" (anuncia), não "incompleta"' test "${R%%|*}" = "indisponivel"
check 'nada é chamado de ausente sem prova' bash -c '! grep -qF ":ausente" <<<"$1"' _ "$R"
check 'e o motivo registrado é "indeterminado"' grep -qF "${APP##*/}:indeterminado" <<<"$R"

echo '── 4. Uma provada ausente e outra sem resposta: esconde, e diz as duas'
R="$(veredito "$APP:1.109.0 $SCHED:1.109.0 $WORKER:1.108.0" 1.109.0 1.108.0)"
check 'veredito é "incompleta"' test "${R%%|*}" = "incompleta"
check 'lista a ausente' grep -qF "${WORKER##*/}:ausente" <<<"$R"
check 'lista a indeterminada' grep -qF "${VOZ##*/}:indeterminado" <<<"$R"

echo '── 5. Sem versão instalada não há controle: anuncia (comportamento de sempre)'
R="$(veredito "$APP:1.109.0" 1.109.0)"
check 'veredito é "indisponivel"' test "${R%%|*}" = "indisponivel"

echo '── 6. Chamada como o agent.sh chama, dentro de $(...): a lista não se perde'
# O agent.sh lê o veredito por `$(...)`, que roda num subshell: a variável
# global preenchida lá dentro some ao voltar. O caso 2 chama direto e não veria.
TRECHO="$(sed -n '/^    R_IMAGENS=/,/^    SEM_RESPOSTA=/p' "$KIT_DIR/agent.sh")"
check 'o trecho do agent.sh foi achado' grep -qF 'veredito_das_imagens_da_release' <<<"$TRECHO"
L="$(PATH="$WORK/bin:$PATH" EXISTEM="$APP:1.109.0 $SCHED:1.109.0 $VOZ:1.109.0 $WORKER:1.108.0" \
  CURRENT_TAG=v1.108.0 LATEST_TAG=v1.109.0 bash -c '
    source "$0/_common.sh" >/dev/null 2>&1
    '"$TRECHO"'
    printf "%s|%s" "$VEREDITO_IMAGENS" "$SEM_RESPOSTA"
  ' "$KIT_DIR")"
check 'veredito é "incompleta"' test "${L%%|*}" = "incompleta"
check 'a linha de log leva a imagem ausente' grep -qF "${WORKER##*/}:ausente" <<<"${L#*|}"

echo '── 7. Imagem existente, mas sem Linux AMD64: não oferece atualização incompatível'
R="$(veredito "$APP:1.109.0 $WORKER:1.109.0 $SCHED:1.109.0 $VOZ:1.109.0 $WORKER:1.108.0" 1.109.0 1.108.0 "$WORKER:1.109.0")"
check 'imagem incompatível não vira prontas' test "${R%%|*}" = "incompleta"
check 'a imagem incompatível aparece no diagnóstico' grep -qF "${WORKER##*/}:ausente" <<<"$R"

echo
if [ "$FAILS" -gt 0 ]; then
  printf '✗ %s verificação(ões) falharam\n' "$FAILS"
  exit 1
fi
echo '✓ a sonda das quatro só esconde a release quando a ausência é provada'
