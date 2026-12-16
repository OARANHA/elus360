#!/usr/bin/env bash
# ELUS360 ADR-0007 superveniente: Linux AMD64 ou ARM64 com OCI comprovada; preflight antes de mutações.
# Registry, Docker e Git são simulados; não há rede, banco, containers ou VPS real.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
source "$ROOT/hostgator-setup-kit/_common.sh"
IMG_NS=ghcr.io/exemplo
: > "$TMP/probes"

ghcr_status() {
  printf 'REGISTRY %s %s\n' "$1" "$2" >> "$TMP/probes"
  if [ "$TEST_OFFLINE" = 1 ]; then printf 000; return; fi
  if [ "$TEST_MISSING" = "$1" ]; then printf 404; return; fi
  printf 200
}
manifesto_tem_plataforma() {
  printf 'OCI %s %s\n' "$1" "$2" >> "$TMP/probes"
  [ "$TEST_BAD_IMAGE" != "$1" ]
}
motivo_sem_buildx() { return 0; }
TEST_OFFLINE=0 TEST_MISSING=__none__ TEST_BAD_IMAGE=__none__
ok() { local name="$1"; shift; "$@" > "$TMP/out" 2>&1 || { echo "✗ $name: $(cat "$TMP/out")"; exit 1; }; echo "✓ $name"; }
reject() { local name="$1"; shift; if "$@" > "$TMP/out" 2>&1; then echo "✗ $name foi aceito"; exit 1; fi; echo "✓ $name"; }

WAHA_IMAGE=devlikeapro/waha:latest-2026.7.2
ok 'quatro imagens próprias e WAHA completas em AMD64' preflight_plataforma_atualizacao v1.102.0 linux/amd64
for img in elus360 elus360-worker elus360-scheduler elus360-voice-agent; do
  grep -Fq "REGISTRY $img 1.102.0" "$TMP/probes" || { echo "✗ GHCR não sondou $img"; exit 1; }
  grep -Fq "OCI $IMG_NS/$img:1.102.0 linux/amd64" "$TMP/probes" || { echo "✗ OCI não sondou $img"; exit 1; }
done
grep -Fq "OCI devlikeapro/waha:latest-2026.11.1 linux/amd64" "$TMP/probes" || { echo '✗ WAHA atual não sondada'; exit 1; }

: > "$TMP/probes"
ok 'ARM64 com quatro imagens e WAHA compatíveis' preflight_plataforma_atualizacao v1.102.0 linux/arm64
grep -Fq "OCI $IMG_NS/elus360:1.102.0 linux/arm64" "$TMP/probes" || { echo '✗ OCI ARM64 não sondado'; exit 1; }
grep -Fq 'OCI devlikeapro/waha:noweb-arm-2026.11.1 linux/arm64' "$TMP/probes"
test "$WAHA_IMAGE" = devlikeapro/waha:latest-2026.7.2
WAHA_IMAGE=devlikeapro/waha:noweb-arm-2026.7.2
: > "$TMP/probes"
ok 'pin ARM64 antigo do kit migra só na sonda ARM64' preflight_plataforma_atualizacao v1.102.0 linux/arm64
grep -Fq 'OCI devlikeapro/waha:noweb-arm-2026.11.1 linux/arm64' "$TMP/probes"
! grep -Fq '2026.7.2' "$TMP/probes" || { echo '✗ a sonda ARM64 mediu o pin antigo'; exit 1; }
test "$WAHA_IMAGE" = devlikeapro/waha:noweb-arm-2026.7.2
for arq in amd64 arm64; do
  case "$arq" in amd64) pin=latest ;; arm64) pin=noweb-arm ;; esac
  WAHA_IMAGE="devlikeapro/waha:$pin-2026.10.1"
  : > "$TMP/probes"
  ok "pin 2026.10.1 migra para $arq" preflight_plataforma_atualizacao v1.102.0 "linux/$arq"
  grep -Fq "OCI devlikeapro/waha:$pin-2026.11.1 linux/$arq" "$TMP/probes"
  test "$WAHA_IMAGE" = "devlikeapro/waha:$pin-2026.10.1"
done
: > "$TMP/probes"
reject 'riscv64 é recusada' preflight_plataforma_atualizacao v1.102.0 linux/riscv64
test ! -s "$TMP/probes" || { echo '✗ registro consultado antes de negar riscv64'; exit 1; }

TEST_MISSING=elus360-voice-agent
reject 'quarta imagem ausente bloqueia update' preflight_plataforma_atualizacao v1.102.0 linux/amd64
grep -Fq 'elus360-voice-agent' "$TMP/out" || { echo '✗ pacote ausente não identificado'; exit 1; }
TEST_MISSING=__none__
TEST_OFFLINE=1
reject 'registry fora do ar bloqueia update' preflight_plataforma_atualizacao v1.102.0 linux/amd64
TEST_OFFLINE=0
TEST_BAD_IMAGE=registry.exemplo/waha-plus:custom
WAHA_IMAGE="$TEST_BAD_IMAGE"
reject 'WAHA customizada incompatível é recusada' preflight_plataforma_atualizacao v1.102.0 linux/amd64
test "$WAHA_IMAGE" = "$TEST_BAD_IMAGE" || { echo '✗ WAHA do operador foi alterada'; exit 1; }
TEST_BAD_IMAGE=__none__
ok 'WAHA customizada compatível em AMD64 é preservada' preflight_plataforma_atualizacao v1.102.0 linux/amd64
grep -Fq 'registry.exemplo/waha-plus:custom linux/amd64' "$TMP/probes"
WAHA_IMAGE=devlikeapro/waha:latest-2026.7.2
ok 'pin antigo do kit migra só na sonda' preflight_plataforma_atualizacao v1.102.0 linux/amd64
reject 'tag móvel não é versão oficial' preflight_plataforma_atualizacao stable linux/amd64
reject 'tag malformada não é versão oficial' preflight_plataforma_atualizacao v1.102 linux/amd64

# A sonda não escreve .env; `gravar_imagens` é quem migra, e só o pin gravado
# pelo próprio kit. Escolha Plus/customizada do operador permanece intacta.
printf 'WAHA_IMAGE=devlikeapro/waha:latest-2026.7.2\n' > "$TMP/env-waha"
gravar_imagens "$TMP/env-waha" 1.102.0 >/dev/null 2>&1
grep -qx 'WAHA_IMAGE=devlikeapro/waha:latest-2026.11.1' "$TMP/env-waha" || { echo '✗ pin antigo não migrou no .env'; exit 1; }
printf 'WAHA_IMAGE=registry.exemplo/waha-plus:custom\n' > "$TMP/env-waha-custom"
gravar_imagens "$TMP/env-waha-custom" 1.102.0 >/dev/null 2>&1
grep -qx 'WAHA_IMAGE=registry.exemplo/waha-plus:custom' "$TMP/env-waha-custom" || { echo '✗ WAHA customizada foi trocada'; exit 1; }
echo '✓ gravar_imagens migra só o pin antigo do kit e preserva WAHA customizada'
printf '\n' > "$TMP/env-waha-ausente"
WAHA_IMAGE=devlikeapro/waha:latest-2026.7.2 gravar_imagens "$TMP/env-waha-ausente" 1.102.0 >/dev/null 2>&1
grep -qx 'WAHA_IMAGE=devlikeapro/waha:latest-2026.11.1' "$TMP/env-waha-ausente" || { echo '✗ pin antigo exportado sem linha no .env não migrou'; exit 1; }
echo '✓ pin antigo exportado pelo updater antigo migra mesmo sem linha no .env'

# Confere a sequência no updater real, não só funções isoladas.
updater="$ROOT/hostgator-setup-kit/update.sh"
linha() { grep -nF "$1" "$updater" | head -1 | cut -d: -f1; }
origem="$(linha 'elus360_origem_confiavel')"
release="$(linha 'elus360_release_publicada_no_main "$TARGET_TAG"')"
dono="$(linha 'recusar_projeto_de_outra_arvore || refuse')"
fetch="$(linha 'git fetch --tags --quiet origin')"
manifestos="$(linha 'ELUS_VEREDITO_IMAGENS=')"
preflight="$(linha 'elif ! MOTIVO_PLATAFORMA="$(preflight_plataforma_atualizacao "$TARGET_TAG"')"
# O backup usa BACKUP_ESPERA_LOCK=300 antes de bash; conferir a chamada
# efetiva sem atrelar a guarda ao prefixo opcional de ambiente.
backup="$(linha 'bash "$KIT_DIR/backup.sh"; then')"
test -n "$origem" && test -n "$release" && test -n "$dono" && test -n "$fetch" && test -n "$manifestos" && test -n "$preflight" && test -n "$backup" || { echo '✗ alguma etapa obrigatória desapareceu'; exit 1; }
test "$origem" -lt "$release" && test "$release" -lt "$dono" && test "$dono" -lt "$fetch" &&
  test "$fetch" -lt "$manifestos" && test "$manifestos" -lt "$preflight" && test "$preflight" -lt "$backup" || { echo '✗ proteção de procedência/arquitetura ocorre após mutações'; exit 1; }
! grep -qE '^if \[ "\$PLATAFORMA_HOST" = linux/arm64 \]' "$updater" || { echo '✗ fallback ARM64 reintroduzido'; exit 1; }
echo '✓ origem, release, propriedade, tag, GHCR e OCI são verificados antes de backup'

# Bootstrap pré-upgrade também deve recusar arquitetura nao suportada SEM alterar a .env.
bootstrap="$ROOT/hostgator-setup-kit/preflight-upgrade.sh"
test -f "$bootstrap"
mkdir -p "$TMP/instalacao" "$TMP/bin"
printf 'services: {}\n' > "$TMP/instalacao/docker-compose.prod.yml"
printf 'WAHA_IMAGE=registry.exemplo/plus:custom\nTEST_SECRET=nao_vazar\n' > "$TMP/instalacao/.env"
cp "$TMP/instalacao/.env" "$TMP/env-antes"
cat > "$TMP/bin/uname" <<'STUB'
#!/usr/bin/env bash
case "$1" in -s) printf 'Linux\n';; -m) printf 'riscv64\n';; *) exit 99;; esac
STUB
cat > "$TMP/bin/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$REGISTRO_DOCKER"
exit 99
STUB
chmod +x "$TMP/bin/"*
: > "$TMP/docker-acoes"
if (cd "$TMP" && REGISTRO_DOCKER="$TMP/docker-acoes" PATH="$TMP/bin:$PATH" bash "$bootstrap" --installation "$TMP/instalacao" --to v1.102.0 > "$TMP/out-bootstrap" 2>&1); then
  echo '✗ bootstrap aceitou riscv64'; exit 1
fi
grep -Fq ELUS_DISTRIBUTION_NO_GO "$TMP/out-bootstrap" || { echo '✗ bootstrap recusou sem explicar plataforma'; exit 1; }
cmp -s "$TMP/instalacao/.env" "$TMP/env-antes" || { echo '✗ bootstrap alterou .env'; exit 1; }
test ! -s "$TMP/docker-acoes" || { echo '✗ bootstrap consultou/alterou Docker em riscv64'; exit 1; }
! grep -Fq nao_vazar "$TMP/out-bootstrap" || { echo '✗ bootstrap vazou segredo'; exit 1; }
echo '✓ bootstrap legado recusa riscv64 sem ler Docker, editar .env ou vazar segredo'

# Exercitar a decisão do SCRIPT de pré-voo com os limites externos isolados.
# As sondas OCI reais já são cobertas acima; aqui o dublê não roda update.sh.
mkdir -p "$TMP/kit-bootstrap/hostgator-setup-kit"
cp "$bootstrap" "$TMP/kit-bootstrap/hostgator-setup-kit/preflight-upgrade.sh"
cat > "$TMP/kit-bootstrap/hostgator-setup-kit/_common.sh" <<'STUB'
load_env() { WAHA_IMAGE="$(sed -n 's/^WAHA_IMAGE=//p' "$1")"; }
plataforma_oci_do_host() { printf 'linux/arm64'; }
preflight_plataforma_atualizacao() { test "${BOOT_OCI:-1}" = 1; }
waha_amd64_conhecido_em_arm() { test "$2" = devlikeapro/waha:latest-2026.7.2; }
elus360_release_tag_comprovada() { test "${BOOT_PROVENANCE:-1}" = 1; }
elus360_origem_confiavel() { test "$1" = https://github.com/OARANHA/elus360.git; }
git() {
  case "$*" in
    'rev-parse --show-toplevel') pwd -P ;;
    'rev-parse HEAD') printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' ;;
    'rev-parse --verify refs/tags/v1.102.0^{commit}') printf '%s\n' "${BOOT_TAG_HEAD:-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}" ;;
    '--no-optional-locks status --porcelain --untracked-files=all')
      [ "${BOOT_STATUS_FAIL:-0}" = 0 ] || return 99
      printf '%s' "${BOOT_DIRTY:-}" ;;
    *'config --get remote.origin.url') printf '%s\n' "${BOOT_ORIGIN:-https://github.com/OARANHA/elus360.git}" ;;
    *) return 99 ;;
  esac
}
STUB
printf '#!/usr/bin/env bash\nexit 99\n' > "$TMP/kit-bootstrap/hostgator-setup-kit/update.sh"
boot() {
  bash "$TMP/kit-bootstrap/hostgator-setup-kit/preflight-upgrade.sh" \
    --installation "$TMP/instalacao" --to v1.102.0 > "$TMP/boot-out" 2>&1
}
printf 'WAHA_IMAGE=devlikeapro/waha:latest-2026.7.2\nTEST_SECRET=nao_vazar\n' > "$TMP/instalacao/.env"
cp "$TMP/instalacao/.env" "$TMP/boot-before"
boot
grep -Fq BOOTSTRAP_WAHA_ARM64 "$TMP/boot-out"
grep -Fq "$TMP/kit-bootstrap/hostgator-setup-kit/update.sh" "$TMP/boot-out"
! grep -Fq 'Rode o updater existente' "$TMP/boot-out" || exit 1
for scenario in provenance dirty status_error wrong_tag wrong_origin oci; do
  (
    case "$scenario" in
      provenance) export BOOT_PROVENANCE=0 ;;
      dirty) export BOOT_DIRTY=dirty ;;
      status_error) export BOOT_STATUS_FAIL=1 ;;
      wrong_tag) export BOOT_TAG_HEAD=outro ;;
      wrong_origin) export BOOT_ORIGIN=https://github.com/outro/fork ;;
      oci) export BOOT_OCI=0 ;;
    esac
    if boot; then echo "✗ bootstrap aceitou $scenario"; exit 1; fi
    ! grep -Fq 'BOOTSTRAP_WAHA_ARM64:' "$TMP/boot-out"
  )
done
cmp -s "$TMP/instalacao/.env" "$TMP/boot-before"
! grep -Fq nao_vazar "$TMP/boot-out" || exit 1
printf 'WAHA_IMAGE=registry.exemplo/plus:custom\n' > "$TMP/instalacao/.env"
boot
grep -Fq 'Rode o updater existente' "$TMP/boot-out"
! grep -Fq 'BOOTSTRAP_WAHA_ARM64:' "$TMP/boot-out" || exit 1
echo '✓ bootstrap ARM64 indica kit exato; falha fechado sem proveniência/OCI, clone limpo ou origem; preserva .env e customizações'

# O carregamento sequencial não pode sombrear funções críticas.
dup="$(cat "$ROOT"/hostgator-setup-kit/{_i18n,_manifestos,_common,_supabase-images,manutencao}.sh | grep -oE '^[A-Za-z_][A-Za-z0-9_]*\(\)' | sort | uniq -d)"
test -z "$dup" || { echo "✗ função duplicada no kit: $dup"; exit 1; }
echo '✓ sem helpers com nomes duplicados'

# Diagnóstico upstream #5821: ausência do plugin é distinta de falha de registro.
(
  source "$ROOT/hostgator-setup-kit/_common.sh"
  docker() { return 1; }
  com_prazo() { shift; "$@"; }
  ghcr_status() { echo "registro não deveria ser consultado" >&2; return 99; }
  if preflight_plataforma_atualizacao v1.102.0 linux/arm64 >"$TMP/diag-buildx" 2>&1; then exit 1; fi
  grep -Fq 'o plugin buildx do Docker não está instalado' "$TMP/diag-buildx"
  ! grep -Fq 'registro não deveria ser consultado' "$TMP/diag-buildx"
)
echo '✓ falta de buildx é diagnosticada antes da consulta ao registro'
