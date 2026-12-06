#!/usr/bin/env bash
# Pré-voo somente-leitura para uma instalação cuja cópia do update.sh é antiga.
# Execute a partir de um clone NOVO do mesmo fork. Não executa o updater.
set -euo pipefail
KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$KIT_DIR/_common.sh"

INSTALLATION=""; TARGET_TAG=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --installation|--to)
      option="$1"; shift
      [ "$#" -gt 0 ] || { printf 'Falta valor para %s\n' "$option" >&2; exit 2; }
      if [ "$option" = --installation ]; then INSTALLATION="$1"; else TARGET_TAG="$1"; fi ;;
    *) printf 'Opção desconhecida: %s\n' "$1" >&2; exit 2 ;;
  esac
  shift
done

[ -n "$INSTALLATION" ] && [ -n "$TARGET_TAG" ] || {
  printf 'Uso: bash hostgator-setup-kit/preflight-upgrade.sh --installation <pasta> --to vX.Y.Z\n' >&2
  exit 2
}
INSTALLATION="$(readlink -f -- "$INSTALLATION")" || exit 2
[ -d "$INSTALLATION" ] && [ -f "$INSTALLATION/docker-compose.prod.yml" ] && [ -f "$INSTALLATION/.env" ] || {
  printf 'Instalação não encontrada (compose e .env necessários): %s\n' "$INSTALLATION" >&2
  exit 2
}

# load_env interpreta os valores como DADOS, não executa o .env. Fica num
# processo isolado e não imprime nem registra nenhuma credencial.
load_env "$INSTALLATION/.env"
PLATAFORMA="$(plataforma_oci_do_host "$(uname -m 2>/dev/null || true)")" || {
  printf 'Sem imagem nativa para este host; o pré-voo não pode aprovar a atualização.\n' >&2
  exit 1
}
preflight_plataforma_atualizacao "$TARGET_TAG" "$PLATAFORMA" || {
  printf 'Atualização recusada antes de qualquer escrita. Não rode o updater antigo para este alvo.\n' >&2
  exit 1
}
printf 'Sonda OCI OK: %s oferece %s nas quatro imagens do CRM e na WAHA efetiva.\n' "$TARGET_TAG" "$PLATAFORMA"
printf 'Nenhum arquivo, contêiner ou banco foi alterado.\n'

# O kit anterior à correção pode validar a WAHA AMD64 antes do checkout e
# sequer definir waha_amd64_conhecido_em_arm. Uma sonda verde do kit novo não
# torna o updater instalado capaz de chegar à migração do pin. Neste caso,
# orientar a execução do kit da release EXATA, com cwd na instalação real.
if [ "$PLATAFORMA" = linux/arm64 ] && waha_amd64_conhecido_em_arm arm64 "${WAHA_IMAGE:-}"; then
  if ! (
    cd "$KIT_DIR/.." || exit 1
    root="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 1
    head="$(git rev-parse HEAD 2>/dev/null)" || exit 1
    target="$(git rev-parse --verify "refs/tags/$TARGET_TAG^{commit}" 2>/dev/null)" || exit 1
    dirty="$(git --no-optional-locks status --porcelain --untracked-files=all 2>/dev/null)" || exit 1
    [ "$root" = "$(pwd -P)" ] &&
    [[ "$head" =~ ^[0-9a-f]{40}$ ]] &&
    [ "$head" = "$target" ] && [ -z "$dirty" ] &&
    elus360_release_tag_comprovada "$TARGET_TAG"
  ); then
    printf 'ELUS_DISTRIBUTION_NO_GO: bootstrap ARM64 exige clone separado, limpo, na release ELUS publicada e comprovada. Não execute o updater antigo.\n' >&2
    exit 1
  fi
  if [ "$(cd "$KIT_DIR/.." && pwd -P)" = "$INSTALLATION" ] ||
     ! elus360_origem_confiavel "$(git -C "$INSTALLATION" config --get remote.origin.url 2>/dev/null || true)"; then
    printf 'ELUS_DISTRIBUTION_NO_GO: bootstrap exige kit separado e instalação do fork oficial ELUS360.\n' >&2
    exit 1
  fi
  printf 'BOOTSTRAP_WAHA_ARM64: updater antigo não é recomendado para este pin.\n'
  printf 'Em janela autorizada, execute o kit comprovado com o diretório da instalação real (backup e guardas normais):\n'
  printf '(cd %q && bash %q --to %q)\n' "$INSTALLATION" "$KIT_DIR/update.sh" "$TARGET_TAG"
else
  printf 'Rode o updater existente com --to %s.\n' "$TARGET_TAG"
fi
