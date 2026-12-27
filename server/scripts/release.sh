#!/usr/bin/env bash
# Релизы clowder-server на компьютере владельца (docs/clowder/server-design.md 8.2).
# Закрытый ключ подписи не покидает этот компьютер: его нет ни в GitHub Secrets,
# ни в workflow. Workflow clowder-server-build только собирает файлы.
#
#   bash server/scripts/release.sh keygen  [--key ФАЙЛ] [--replace]
#   bash server/scripts/release.sh sign    (--latest | --run RUN_ID | --dir ПАПКА) [--key ФАЙЛ] [--yes]
#   bash server/scripts/release.sh publish --dir ПАПКА [--repo ВЛАДЕЛЕЦ/ИМЯ] [--fingerprint-at АДРЕС] [--dry-run]
#   bash server/scripts/release.sh verify  (--dir ПАПКА | --tag server-vX.Y.Z [--repo ВЛАДЕЛЕЦ/ИМЯ])
#
# keygen   новый ключ Ed25519 под паролем (по умолчанию ~/.clowder-release/signing-key.pem,
#          0600); открытый ключ записывается в server/install.sh и
#          server/internal/release/key.go — их нужно закоммитить и собрать релиз.
# sign     скачивает файлы запуска clowder-server-build (последнего удачного вашего или --run;
#          gh run download) или берёт папку; у запуска сверяет по GitHub, что это
#          clowder-server-build, начатый кнопкой вами, и что коммит в RELEASE — его коммит;
#          проверяет SHA256SUMS и что install.sh и обе программы несут ключ этого
#          репозитория; показывает версию, коммит и ветку, спрашивает и пишет
#          SHA256SUMS.sig (пароль ключа спросит openssl).
# publish  создаёт релиз server-v<версия> со всеми файлами в публичном репозитории релизов;
#          в заметках — где сверить отпечаток ключа (FINGERPRINT_AT или --fingerprint-at).
# verify   проверяет папку или опубликованный релиз так же, как это сделает сервер.
#
# Нужны OpenSSL 3 (brew install openssl@3; /usr/bin/openssl в macOS — LibreSSL) и gh.
set -euo pipefail

SERVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_REPO="cipheroute/clowder-ssh"
RELEASES_REPO="cipheroute/clowder-ssh"
WORKFLOW="clowder-server-build.yml"
DEFAULT_KEY="${HOME}/.clowder-release/signing-key.pem"
# Where the owner published the release key's fingerprint, outside the release
# page (override with --fingerprint-at if published on an external site/profile):
# the release notes send readers there (R2-12). The page of a release cannot
# vouch for its own key.
FINGERPRINT_AT="https://github.com/cipheroute/clowder-ssh/blob/main/docs/sync-and-security.md#clowder-server-release-signing-key"
# The files of a release; SHA256SUMS lists exactly these.
RELEASE_FILES=(clowder-server-linux-amd64 clowder-server-linux-arm64 install.sh RELEASE)

info() { printf '%s\n' "$*"; }
die() {
  printf 'Ошибка: %s\n' "$*" >&2
  exit 1
}
usage() { sed -n '2,/^[^#]/s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"; }

# A key being made is written here first; removed if keygen stops half way.
KEYGEN_TMP=""
VERIFY_TMP=""
# shellcheck disable=SC2317,SC2329 # called by the EXIT trap
cleanup() {
  if [[ -n "$KEYGEN_TMP" ]]; then
    rm -f "$KEYGEN_TMP"
  fi
  if [[ -n "$VERIFY_TMP" ]]; then
    rm -rf "$VERIFY_TMP"
  fi
  return 0
}
trap cleanup EXIT

find_openssl() {
  local c
  for c in openssl /opt/homebrew/opt/openssl@3/bin/openssl /usr/local/opt/openssl@3/bin/openssl; do
    command -v "$c" >/dev/null 2>&1 || continue
    if [[ "$("$c" version 2>/dev/null)" =~ ^OpenSSL\ [3-9]\. ]]; then
      OPENSSL="$(command -v "$c")"
      return 0
    fi
  done
  die "нужен OpenSSL 3: brew install openssl@3 (системный /usr/bin/openssl — LibreSSL, он не подписывает так)."
}

sum_of() { "$OPENSSL" dgst -sha256 -r "$1" | awk '{print $1}'; }

# script_key / go_key FILE: the release key in install.sh (RELEASE_PUBKEY) or key.go.
script_key() { sed -n 's/^RELEASE_PUBKEY="\([A-Za-z0-9+/=]*\)"$/\1/p' "$1"; }
go_key() { sed -n 's/^var publicKey = "\([A-Za-z0-9+/=]*\)"$/\1/p' "$1"; }

# fingerprint KEY: hex SHA-256 of the DER key (printf '%s' KEY | base64 -d | sha256sum).
fingerprint() {
  printf '%s' "$1" | "$OPENSSL" base64 -d -A | "$OPENSSL" dgst -sha256 -r | awk '{print $1}'
}

pem_of() { printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$1"; }

# The key this repository trusts: install.sh and key.go must agree.
repo_key() {
  local a b
  a="$(script_key "${SERVER_DIR}/install.sh")"
  b="$(go_key "${SERVER_DIR}/internal/release/key.go")"
  [[ "$a" == "$b" ]] || die "install.sh и internal/release/key.go доверяют разным ключам — запустите keygen заново или исправьте вручную."
  printf '%s' "$a"
}

# replace_line FILE PATTERN NEWLINE: replace the one line matching the
# extended regex PATTERN. Written back into the same file, which keeps its
# mode (no stat: its flags differ between BSD and GNU).
replace_line() {
  local file="$1" pattern="$2" line="$3" n
  n="$(grep -cE "$pattern" "$file" || true)"
  [[ "$n" == 1 ]] || die "в ${file} не одна строка ${pattern} (найдено ${n})."
  awk -v p="$pattern" -v l="$line" '$0 ~ p {print l; next} {print}' "$file" >"${file}.new"
  cat "${file}.new" >"$file"
  rm -f "${file}.new"
}

# --- keygen ----------------------------------------------------------------------

cmd_keygen() {
  local key="$DEFAULT_KEY" replace=0 pass=""
  while (($# > 0)); do
    case "$1" in
      --key) key="${2:?}"; shift ;;
      --replace) replace=1 ;;
      --pass) pass="${2:?}"; shift ;; # openssl -passout/-passin form (pass:, env:, file:), for scripts and tests
      *) die "неизвестный параметр $1" ;;
    esac
    shift
  done
  find_openssl
  [[ ! -e "$key" ]] || die "${key} уже есть: новый ключ туда не пишу."
  local current
  current="$(repo_key)"
  if [[ -n "$current" && "$replace" != 1 ]]; then
    die "в репозитории уже есть ключ релизов $(fingerprint "$current"). Новый ключ — только с --replace: установленные серверы со старым ключом откажутся от релизов, подписанных новым (обновлять их придётся через --binary)."
  fi
  install -d -m 0700 "$(dirname "$key")"
  local passargs=()
  [[ -n "$pass" ]] && passargs=(-passout "$pass")
  info "Новый ключ Ed25519 в ${key}. openssl спросит пароль ключа дважды — запомните его, без него не подписать."
  # The plain key stays in this shell's memory (printf is a builtin): the
  # public half comes from it, so the passphrase is asked only to set it.
  # genpkey -aes-256-cbc would stretch it with only 2048 PBKDF2 rounds;
  # pkcs8 -iter 600000 makes each guess 300 times dearer.
  local plain pub
  plain="$("$OPENSSL" genpkey -algorithm ed25519)" || die "openssl genpkey не сработал."
  pub="$(printf '%s\n' "$plain" | "$OPENSSL" pkey -pubout -outform DER | "$OPENSSL" base64 -A)"
  KEYGEN_TMP="${key}.new"
  rm -f "$KEYGEN_TMP"
  if ! (umask 077 && printf '%s\n' "$plain" |
    "$OPENSSL" pkcs8 -topk8 -v2 aes-256-cbc -iter 600000 ${passargs[@]+"${passargs[@]}"} -out "$KEYGEN_TMP") ||
    ! [[ -s "$KEYGEN_TMP" ]]; then
    plain=""
    die "ключ не создан: пароль не введён или не совпал. Запустите keygen ещё раз."
  fi
  plain=""
  [[ "$pub" =~ ^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$ ]] || die "неожиданный открытый ключ: ${pub}"
  # Only a complete key takes its place: a failed run can simply be repeated.
  mv "$KEYGEN_TMP" "$key"
  KEYGEN_TMP=""
  replace_line "${SERVER_DIR}/install.sh" '^RELEASE_PUBKEY="[A-Za-z0-9+/=]*"$' "RELEASE_PUBKEY=\"${pub}\""
  replace_line "${SERVER_DIR}/internal/release/key.go" '^var publicKey = "[A-Za-z0-9+/=]*"$' "var publicKey = \"${pub}\""
  info "Готово. Ключ релизов: $(fingerprint "$pub")"
  info "Открытый ключ записан в server/install.sh и server/internal/release/key.go — закоммитьте их."
  info "Закрытый ключ: ${key}. Сохраните копию в надёжном месте (без него новые релизы не подписать)."
}

# --- проверки папки релиза --------------------------------------------------------

# check_dir DIR: what the server will check, plus that the release carries
# the repository's key everywhere.
check_dir() {
  local dir="$1" key f want n
  key="$(repo_key)"
  [[ -n "$key" ]] || die "в репозитории нет ключа релизов: сначала release.sh keygen."
  for f in "${RELEASE_FILES[@]}" SHA256SUMS; do
    [[ -f "${dir}/${f}" ]] || die "в ${dir} нет ${f}."
  done
  n="$(grep -c . "${dir}/SHA256SUMS" || true)"
  [[ "$n" == "${#RELEASE_FILES[@]}" ]] || die "в SHA256SUMS ${n} строк, а файлов релиза ${#RELEASE_FILES[@]}."
  for f in "${RELEASE_FILES[@]}"; do
    want="$(awk -v n="$f" '$2 == n || $2 == "*" n {c++; s = $1} END {if (c == 1) print s}' "${dir}/SHA256SUMS")"
    [[ -n "$want" ]] || die "в SHA256SUMS нет строки для ${f}."
    [[ "$(sum_of "${dir}/${f}")" == "$want" ]] || die "${f} не совпадает с SHA256SUMS."
  done
  [[ "$(script_key "${dir}/install.sh")" == "$key" ]] ||
    die "install.sh релиза доверяет другому ключу, чем этот репозиторий ($(fingerprint "$key"))."
  for f in clowder-server-linux-amd64 clowder-server-linux-arm64; do
    LC_ALL=C grep -a -q -F "$key" "${dir}/${f}" || die "в ${f} нет ключа релизов этого репозитория."
  done
  release_field version "$dir" >/dev/null
}

release_field() {
  local v
  v="$(sed -n "s/^$1=//p" "$2/RELEASE" | head -1)"
  [[ -n "$v" ]] || die "в RELEASE нет $1."
  if [[ "$1" == version && ! "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    die "версия в RELEASE «${v}» — не X.Y.Z."
  fi
  printf '%s' "$v"
}

verify_sig() {
  local dir="$1" pem
  pem="$(mktemp)"
  pem_of "$(repo_key)" >"$pem"
  if "$OPENSSL" pkeyutl -verify -pubin -inkey "$pem" -rawin -in "${dir}/SHA256SUMS" -sigfile "$2" >/dev/null 2>&1; then
    rm -f "$pem"
    return 0
  fi
  rm -f "$pem"
  return 1
}

# --- sign --------------------------------------------------------------------------

cmd_sign() {
  local run="" dir="" key="$DEFAULT_KEY" yes=0 passin=""
  while (($# > 0)); do
    case "$1" in
      --run) run="${2:?}"; shift ;;
      --latest) run=latest ;;
      --dir) dir="${2:?}"; shift ;;
      --key) key="${2:?}"; shift ;;
      --yes) yes=1 ;;
      --passin) passin="${2:?}"; shift ;;
      *) die "неизвестный параметр $1" ;;
    esac
    shift
  done
  find_openssl
  [[ -n "$run" || -n "$dir" ]] || die "укажите --latest, --run RUN_ID (запуск clowder-server-build) или --dir ПАПКА."
  [[ -f "$key" ]] || die "нет ключа ${key} (release.sh keygen или --key ФАЙЛ)."
  local run_sha="" run_branch=""
  if [[ -n "$run" ]]; then
    command -v gh >/dev/null || die "нужен gh (brew install gh; gh auth login)."
    local owner
    owner="$(gh api user --jq .login)"
    [[ -n "$owner" ]] || die "gh не знает, кто вы: gh auth login."
    if [[ "$run" == latest ]]; then
      run="$(gh run list --repo "$SOURCE_REPO" --workflow "$WORKFLOW" --status success --user "$owner" --limit 1 --json databaseId --jq '.[0].databaseId // empty')"
      [[ -n "$run" ]] || die "удачных запусков ${WORKFLOW} от ${owner} нет: нажмите Run workflow (см. server/README.md)."
    fi
    [[ "$run" =~ ^[0-9]+$ ]] || die "--run: номер запуска (число из адреса …/actions/runs/<номер>)."
    # The run as GitHub knows it, not as its artifact says (R2-10): anyone
    # who can push to a branch can start the workflow there and write any
    # commit into RELEASE.
    local f=() line
    while IFS= read -r line; do f+=("$line"); done < <(gh api "repos/${SOURCE_REPO}/actions/runs/${run}" --jq '.head_sha, .head_branch, .actor.login, .event, .path')
    ((${#f[@]} == 5)) || die "не удалось прочитать запуск ${run} (gh api)."
    [[ "${f[3]}" == workflow_dispatch ]] || die "запуск ${run} начат не кнопкой Run workflow (событие ${f[3]}): не подписываю."
    [[ "${f[4]%%@*}" == ".github/workflows/${WORKFLOW}" ]] || die "запуск ${run} — не ${WORKFLOW} (${f[4]}): не подписываю."
    [[ "${f[2]}" == "$owner" ]] || die "запуск ${run} начал ${f[2]}, а не вы (${owner}): не подписываю."
    run_sha="${f[0]}"
    run_branch="${f[1]}"
    local names
    names="$(gh api "repos/${SOURCE_REPO}/actions/runs/${run}/artifacts" --jq '.artifacts[] | select(.expired | not) | .name')"
    local name
    name="$(printf '%s\n' "$names" | grep -E '^clowder-server-[0-9]+\.[0-9]+\.[0-9]+$' | head -1 || true)"
    [[ -n "$name" ]] || die "у запуска ${run} нет живого артефакта clowder-server-X.Y.Z (артефакты хранятся 30 дней)."
    dir="${dir:-${HOME}/clowder-releases/${name}}"
    [[ ! -e "$dir" ]] || die "${dir} уже есть: укажите другую --dir."
    gh run download "$run" --repo "$SOURCE_REPO" --name "$name" --dir "$dir"
  fi
  check_dir "$dir"
  local version commit
  version="$(release_field version "$dir")"
  commit="$(sed -n 's/^commit=//p' "${dir}/RELEASE" | head -1)"
  if [[ -n "$run_sha" && "$commit" != "$run_sha" ]]; then
    die "в RELEASE коммит ${commit:-?}, а запуск ${run} собран из ${run_sha}: не подписываю."
  fi
  info "Релиз clowder-server ${version}, коммит ${commit:-неизвестен}${run_branch:+, ветка ${run_branch}}"
  info "Ключ релизов: $(fingerprint "$(repo_key)")"
  sed 's/^/  /' "${dir}/SHA256SUMS"
  if [[ "$yes" != 1 ]]; then
    local answer
    read -r -p "Подписать этот SHA256SUMS? [y/N] " answer
    [[ "$answer" == y || "$answer" == Y ]] || die "не подписано."
  fi
  local inargs=()
  [[ -n "$passin" ]] && inargs=(-passin "$passin")
  "$OPENSSL" pkeyutl -sign -rawin -inkey "$key" ${inargs[@]+"${inargs[@]}"} -in "${dir}/SHA256SUMS" -out "${dir}/SHA256SUMS.sig.new"
  # A key other than the repository's one makes a signature no server accepts.
  verify_sig "$dir" "${dir}/SHA256SUMS.sig.new" || {
    rm -f "${dir}/SHA256SUMS.sig.new"
    die "подпись не проверяется ключом репозитория: ${key} — не тот ключ."
  }
  mv -f "${dir}/SHA256SUMS.sig.new" "${dir}/SHA256SUMS.sig"
  info "Подписано: ${dir}/SHA256SUMS.sig"
  info "Дальше: bash server/scripts/release.sh publish --dir ${dir}"
}

# --- verify ------------------------------------------------------------------------

check_signed() {
  local dir="$1"
  check_dir "$dir"
  [[ -f "${dir}/SHA256SUMS.sig" ]] || die "в ${dir} нет SHA256SUMS.sig (release.sh sign)."
  verify_sig "$dir" "${dir}/SHA256SUMS.sig" || die "SHA256SUMS.sig не проверяется ключом $(fingerprint "$(repo_key)")."
}

cmd_verify() {
  local dir="" tag="" repo="$RELEASES_REPO"
  while (($# > 0)); do
    case "$1" in
      --dir) dir="${2:?}"; shift ;;
      --tag) tag="${2:?}"; shift ;;
      --repo) repo="${2:?}"; shift ;;
      *) die "неизвестный параметр $1" ;;
    esac
    shift
  done
  find_openssl
  if [[ -n "$tag" ]]; then
    # Download as a server would: anonymous HTTPS from the public repository.
    VERIFY_TMP="$(mktemp -d)"
    dir="$VERIFY_TMP"
    local f
    for f in "${RELEASE_FILES[@]}" SHA256SUMS SHA256SUMS.sig; do
      curl -fsSL --proto '=https' -o "${dir}/${f}" "https://github.com/${repo}/releases/download/${tag}/${f}" ||
        die "не удалось скачать ${f} из ${repo} ${tag}."
    done
  fi
  [[ -n "$dir" ]] || die "укажите --dir ПАПКА или --tag server-vX.Y.Z."
  check_signed "$dir"
  info "Релиз $(release_field version "$dir") в порядке: подпись $(fingerprint "$(repo_key)"), суммы и ключ во всех файлах."
}

# --- publish -----------------------------------------------------------------------

cmd_publish() {
  local dir="" repo="$RELEASES_REPO" dry=0 fingerprint_at="$FINGERPRINT_AT"
  while (($# > 0)); do
    case "$1" in
      --dir) dir="${2:?}"; shift ;;
      --repo) repo="${2:?}"; shift ;;
      --fingerprint-at) fingerprint_at="${2:?}"; shift ;;
      --dry-run) dry=1 ;;
      *) die "неизвестный параметр $1" ;;
    esac
    shift
  done
  find_openssl
  [[ -n "$dir" ]] || die "укажите --dir ПАПКА (после release.sh sign)."
  if [[ -z "$fingerprint_at" ]]; then
    ((dry)) || die "не задано, где опубликован отпечаток ключа (вне репозитория): впишите адрес в FINGERPRINT_AT в release.sh или передайте --fingerprint-at АДРЕС."
    fingerprint_at="(не задано: FINGERPRINT_AT)"
  fi
  check_signed "$dir"
  local version commit tag fp
  version="$(release_field version "$dir")"
  commit="$(sed -n 's/^commit=//p' "${dir}/RELEASE" | head -1)"
  tag="server-v${version}"
  fp="$(fingerprint "$(repo_key)")"
  local notes="${dir}/release-notes.md"
  cat >"$notes" <<EOF
clowder-server ${version} — сервер проектов Clowder (Ubuntu 22.04/24.04, Debian 12/13; amd64, arm64).
Собран из ${SOURCE_REPO}@${commit:-?} workflow clowder-server-build.

Ключ релизов: \`${fp}\`. \`SHA256SUMS\` подписан им (\`SHA256SUMS.sig\`, Ed25519);
install.sh и программа проверяют подпись до запуска скачанного.

Установка. Сначала проверьте install.sh: этой странице одной верить нельзя, отпечаток
ключа сверьте с опубликованным владельцем в другом месте: ${fingerprint_at}

\`\`\`bash
u=https://github.com/${repo}/releases/download/${tag}
curl -fsSLO "\$u/install.sh" -O "\$u/SHA256SUMS" -O "\$u/SHA256SUMS.sig"
key="\$(sed -n 's/^RELEASE_PUBKEY="\\(.*\\)"\$/\\1/p' install.sh)"
printf '%s' "\$key" | base64 -d | sha256sum     # = ${fp}
printf -- '-----BEGIN PUBLIC KEY-----\\n%s\\n-----END PUBLIC KEY-----\\n' "\$key" > release-key.pem
openssl pkeyutl -verify -pubin -inkey release-key.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig
sha256sum -c --ignore-missing SHA256SUMS         # install.sh: OK
sudo bash install.sh install --domain clowder.example.com --email you@example.com --release-url "\$u"
\`\`\`

Обновление — проверенной копией, которую оставила установка (скачивать install.sh заново не нужно):
\`sudo bash /opt/clowder/install.sh update --release-url https://github.com/${repo}/releases/download/${tag}\`
EOF
  local files=()
  local f
  for f in "${RELEASE_FILES[@]}" SHA256SUMS SHA256SUMS.sig; do files+=("${dir}/${f}"); done
  local cmd=(gh release create "$tag" "${files[@]}" --repo "$repo" --title "clowder-server ${version}" --notes-file "$notes" --latest=false)
  if [[ "$dry" == 1 ]]; then
    info "Без --dry-run выполню:"
    printf ' %q' "${cmd[@]}"
    printf '\n\n'
    cat "$notes"
    return 0
  fi
  command -v gh >/dev/null || die "нужен gh (brew install gh; gh auth login)."
  if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
    die "релиз ${tag} в ${repo} уже есть: выпуск не переписываю (новая версия — новый тег)."
  fi
  "${cmd[@]}"
  info "Опубликовано: https://github.com/${repo}/releases/tag/${tag}"
  info "Проверка как с сервера: bash server/scripts/release.sh verify --tag ${tag}"
}

main() {
  local sub="${1:-}"
  [[ $# -gt 0 ]] && shift
  case "$sub" in
    keygen) cmd_keygen "$@" ;;
    sign) cmd_sign "$@" ;;
    publish) cmd_publish "$@" ;;
    verify) cmd_verify "$@" ;;
    -h | --help | help | "") usage ;;
    *) die "неизвестная команда ${sub} (см. --help)" ;;
  esac
}

main "$@"
