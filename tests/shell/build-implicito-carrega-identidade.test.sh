#!/usr/bin/env bash
# #5196: identidade de imagens e recuperação de pull no contrato ELUS360.
# O upstream permitia build implícito dos três serviços; o fork distribui as
# quatro imagens publicadas e proíbe fallback automático no updater.
# Provar o contrato do fork, manter retry antes da manutenção, a prova da
# árvore limpa e o diagnóstico de instalações legadas. Sem Docker real.
set -uo pipefail
# Dentro de um hook do git estas variáveis apontam para o repositório de quem
# chamou, e o repositório descartável do passo 5 as herdaria.
unset $(git rev-parse --local-env-vars)

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
COMPOSE="$REPO_ROOT/docker-compose.prod.yml"
UPDATE="$REPO_ROOT/hostgator-setup-kit/update.sh"
KIT="$REPO_ROOT/hostgator-setup-kit"
WORK="$(mktemp -d)" || exit 1
trap 'rm -rf "$WORK"' EXIT

FAILS=0
check() {  # check <descrição> <comando de verificação...>
  if "${@:2}"; then printf '  ✓ %s\n' "$1"; else printf '  ✗ %s\n' "$1"; FAILS=$((FAILS + 1)); fi
}

# Exigir presença dos serviços e de image:, não apenas ausência de build.
servico_tem_imagem() {
  awk -v svc="$1" '
    /^  [A-Za-z0-9_.-]+:$/ { dentro = ($0 == "  " svc ":"); next }
    dentro && /^    image:[[:space:]]*[^[:space:]]/ { achou = 1 }
    END { exit(achou ? 0 : 1) }
  ' "$COMPOSE"
}
servico_tem_build() {
  awk -v svc="$1" '
    /^  [A-Za-z0-9_.-]+:$/ { dentro = ($0 == "  " svc ":"); next }
    dentro && /^    build:/ { achou = 1 }
    END { exit(achou ? 0 : 1) }
  ' "$COMPOSE"
}
echo "── 1. Quatro imagens publicadas; nenhum build no compose de produção"
for svc in app worker scheduler voice-agent; do
  check "$svc: serviço tem image:" servico_tem_imagem "$svc"
  check "$svc: não tem build: em produção" eval '! servico_tem_build "$svc"'
done
echo "── 2. Entrypoints não permitem override de build"
for script in install.sh update.sh; do
  cat > "$WORK/$script" <<'SH'
#!/usr/bin/env bash
source "$1/_common.sh"
! build_local_pedido
SH
  check "$script: DESKCOMM_BUILD_LOCAL=1 não libera build" \
    env DESKCOMM_BUILD_LOCAL=1 bash "$WORK/$script" "$KIT"
done
check "subir_o_parque usa --no-build" grep -q 'dc up -d --no-build' "$KIT/_common.sh"
echo "── 3. Download antes de manutenção e pins persistidos"
linha_pull="$(grep -nE '^if ! baixar_imagens_da_versao \.env' "$UPDATE" | head -1 | cut -d: -f1)"
linha_pausa="$(grep -nE '^[[:space:]]+pausar_o_que_fala_com_o_banco$' "$UPDATE" | head -1 | cut -d: -f1)"
linha_pins="$(grep -nE '^gravar_imagens \.env' "$UPDATE" | head -1 | cut -d: -f1)"
ordem() { [ -n "$linha_pull" ] && [ -n "$linha_pausa" ] && [ -n "$linha_pins" ] && [ "$linha_pull" -lt "$linha_pausa" ] && [ "$linha_pull" -lt "$linha_pins" ]; }
check "pull antes de parar serviços e gravar pins" ordem
check "pull incompleto recusa sem build automático" grep -qF 'refuse "ELUS_DISTRIBUTION_NO_GO: pull incompleto; build automático proibido.' "$UPDATE"
echo "── 4. Retry único do pull"
CORPO_PULL="$(awk '/^baixar_imagens_da_versao\(\) \{/{f=1} f{print} f && /^\}$/{exit}' "$KIT/_common.sh")"
pull_chamadas="$(printf '%s\n' "$CORPO_PULL" | grep -cE '^[[:space:]]*(if )?!?[[:space:]]*dc pull( |;|$)')"
check "duas chamadas de dc pull, sem laço" test "$pull_chamadas" -eq 2
check "a mensagem identifica a retentativa" grep -qi 'tentar.*uma vez mais\|segunda tentativa' <<<"$CORPO_PULL"
echo
echo "── 5. A revisão só é carimbada com a árvore limpa"
# Um repositório descartável com o `.gitignore` REAL: é ele que decide se as
# marcas que o kit grava na pasta do projeto sujam a árvore ou não.
ARV="$WORK/arvore"
git_iso() { GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$ARV" "$@"; }
mkdir -p "$ARV"
cp "$REPO_ROOT/.gitignore" "$ARV/.gitignore"
printf 'codigo\n' > "$ARV/Dockerfile.worker"
git_iso init -q
git_iso add -A
git_iso -c user.email=t@t -c user.name=t commit -qm base
HEAD_ARV="$(git_iso rev-parse HEAD)"
revisao() { GIT_CEILING_DIRECTORIES="$WORK" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 bash -c ". '$KIT/_common.sh'; revisao_da_arvore_limpa '$1'" 2>/dev/null; }
check "árvore limpa: a revisão é o commit do disco" test "$(revisao "$ARV")" = "$HEAD_ARV"
# As marcas que o update.sh grava ANTES do export (a origem da ida é escrita
# logo depois do `git checkout`): se sujassem, a revisão sairia vazia em toda
# atualização para frente, e o carimbo do #5196 nunca aconteceria.
mkdir -p "$ARV/backups"
for m in .update-de-onde-vim .update-run-tentado .update.lock .update.log .deskcomm-update-diagnostico.log \
         .deskcomm-env-antes-do-update .deskcomm-site-url-avisado .env backups/banco.sql.gz; do
  : > "$ARV/$m"
done
check "as marcas do kit não sujam a árvore: a revisão continua" test "$(revisao "$ARV")" = "$HEAD_ARV"
printf 'remendo\n' >> "$ARV/Dockerfile.worker"
check "remendo num arquivo versionado: a revisão sai vazia" test -z "$(revisao "$ARV")"
git_iso checkout -q -- Dockerfile.worker
printf 'novo\n' > "$ARV/arquivo-novo.ts"
check "arquivo novo fora do .gitignore: a revisão sai vazia" test -z "$(revisao "$ARV")"
rm -f "$ARV/arquivo-novo.ts"
check "controle: limpa de novo, a revisão volta" test "$(revisao "$ARV")" = "$HEAD_ARV"
mkdir -p "$WORK/sem-git"
check "pasta sem git: a revisão sai vazia" test -z "$(revisao "$WORK/sem-git")"

echo
echo "── 6. diagnostico.sh: revision sem o version do CI é imagem construída aqui"
# Dublê do docker: responde o que o diagnóstico pergunta, com os labels do
# cenário em L_SOURCE/L_REVISION/L_VERSION (vazio = label ausente).
mkdir -p "$WORK/bin" "$WORK/proj"
cat > "$WORK/bin/docker" <<'DUBLE'
#!/usr/bin/env bash
rotulo() { if [ -n "$1" ]; then printf '%s\n' "$1"; else printf '<no value>\n'; fi; }
case "$1" in
  info) exit 0 ;;
  compose) printf 'worker|ghcr.io/x/deskcomm-worker:1.0.0\napp|ghcr.io/x/deskcommcrm:1.0.0\n' ;;
  image)
    fmt="${!#}"
    case "$fmt" in
      *image.source*)   rotulo "${L_SOURCE:-}" ;;
      *image.revision*) rotulo "${L_REVISION:-}" ;;
      *image.version*)  rotulo "${L_VERSION:-}" ;;
      *Created*)        printf '2026-11-01T00:00:00Z\n' ;;
    esac ;;
  *) exit 1 ;;
esac
DUBLE
chmod +x "$WORK/bin/docker"
: > "$WORK/proj/docker-compose.prod.yml"
printf 'WORKER_IMAGE=ghcr.io/x/deskcomm-worker:1.0.0\n' > "$WORK/proj/.env"
SHA_FALSO="$(printf '%040d' 0 | tr 0 a)"
diag() {  # diag <source> <revision> <version> → exit do diagnóstico
  ( cd "$WORK/proj" && L_SOURCE="$1" L_REVISION="$2" L_VERSION="$3" PATH="$WORK/bin:$PATH" \
      bash "$KIT/diagnostico.sh" >/dev/null 2>&1 )
}
diag_e() { diag "$1" "$2" "$3"; [ "$?" -eq "$4" ]; }
SRC=https://github.com/melgarafael/DeskcommCRM
check "imagem do CI (source+revision+version): NÃO afetada, exit 0" diag_e "$SRC" "$SHA_FALSO" 1.0.0 0
check "construída aqui pelo up -d, com revision e sem version: afetada, exit 1" diag_e "$SRC" "$SHA_FALSO" "" 1
check "construída aqui sem label nenhum (legado): afetada, exit 1" diag_e "" "" "" 1
check "construída aqui com o label de revisão VAZIO: afetada, exit 1" diag_e "$SRC" "" "" 1

echo
if [ "$FAILS" -eq 0 ]; then
  echo "OK — distribuição sem build automático, retry e identidade verificados."
else
  echo "FALHOU — $FAILS prova(s)."
fi
exit $((FAILS > 0))
