#!/usr/bin/env bash
# Clowder server: установка, обновление и откат на Ubuntu 22.04/24.04 и Debian 12/13
# (docs/clowder/server-design.md, раздел 8).
#
#   sudo bash install.sh install  (--domain clowder.example.com | --domain-auto-sslip)
#                                 [--email you@example.com] [--non-interactive]
#                                 (--binary ./clowder-server-linux-amd64 | --release-url URL [--sha256 SUM])
#                                 [--setup-code-file /root/clowder-setup-code.txt]
#   sudo bash /opt/clowder/install.sh update (--binary ФАЙЛ [--script install.sh] | --release-url URL [--sha256 SUM])
#                                 [--allow-downgrade]
#   sudo bash install.sh rollback [--keep-data | --restore-data]
#   sudo bash install.sh s3       --endpoint https://s3.<регион>.backblazeb2.com --bucket ИМЯ
#                                 [--prefix vps1] [--region R] [--keep N]   (ключ спросит)
#   sudo bash install.sh s3       --off
#   sudo bash install.sh status   [--json]
#   sudo bash install.sh doctor   [--json] (= sudo clowder-server doctor: всё ли в порядке)
#   sudo bash install.sh uninstall [--purge]
#
# Что ставится:
#   /opt/clowder/bin/clowder-server        программа (прежняя версия — clowder-server.prev)
#   /opt/clowder/install.sh                проверенная копия этого скрипта: обновлять ею
#   /usr/local/bin/clowder-server          обёртка: команды от имени пользователя clowder
#   /var/lib/clowder                       база SQLite и бэкапы (только пользователь clowder)
#   /etc/clowder/server.env                настройки службы
#   /etc/clowder/s3/s3.env                 ключ S3 (install.sh s3): группа clowder-s3, её нет у службы
#   clowder-server.service                 служба systemd (127.0.0.1:8787, с ограничениями)
#   clowder-backup.timer                   бэкап каждую ночь в 03:30, хранится 14 последних;
#                                          с /etc/clowder/s3/s3.env (install.sh s3) — и в S3/B2
#   Caddy (официальный репозиторий)        HTTPS с сертификатом Let's Encrypt, прокси на 8787
#                                          (с чужими сайтами: /etc/caddy/clowder.caddy + import)
#   unattended-upgrades                    автообновления системы и Caddy
#
# --release-url: папка релиза с clowder-server-linux-<amd64|arm64>, install.sh, RELEASE,
# SHA256SUMS и SHA256SUMS.sig. Скачанное запускается, только если SHA256SUMS подписан
# ключом релизов (Ed25519, зашит ниже и в программу; проверка — openssl pkeyutl -verify
# -rawin), суммы файлов в нём совпали, а версия в RELEASE — та же, что у программы.
# Проверенный install.sh релиза сам выполняет это обновление (службы, обёртка, папки) и
# остаётся как /opt/clowder/install.sh: следующие обновления запускайте им, а не скачанным
# заново — скачанному скрипту верить не на чем. С --binary то же делает --script: install.sh,
# сумму которого вы сверили.
# Релиз без подписи — только с --sha256, полученным не с того же хоста.
set -euo pipefail

# CLOWDER_INSTALL_ROOT, CLOWDER_INSTALL_LISTEN and CLOWDER_INSTALL_HEALTH_WAIT
# exist for tests (server/internal/installtest): a sandbox root with stubbed
# systemctl/runuser instead of the real system.
ROOT="${CLOWDER_INSTALL_ROOT:-}"
PREFIX="${ROOT}/opt/clowder"
BIN="${PREFIX}/bin/clowder-server"
PREV="${BIN}.prev"
DATA="${ROOT}/var/lib/clowder"
ETC="${ROOT}/etc/clowder"
ENV_FILE="${ETC}/server.env"
# The S3 key lives in its own folder, hidden from serve (InaccessiblePaths).
# A folder, not the file: install.sh s3 renames a new file into place, and
# that would detach a mount over the file itself in serve's namespace. The
# folder and the key belong to the group clowder-s3, which serve does not
# have: hiding alone does not stop serve from reading it through
# /proc/<pid>/root of a backup process of the same user (R2-8).
S3_DIR="${ETC}/s3"
S3_ENV="${S3_DIR}/s3.env"
S3_GROUP=clowder-s3
STATE="${ETC}/install.state"
WRAPPER="${ROOT}/usr/local/bin/clowder-server"
SVC_USER=clowder
SERVICE=clowder-server
LISTEN="${CLOWDER_INSTALL_LISTEN:-127.0.0.1:8787}"
HEALTH_WAIT="${CLOWDER_INSTALL_HEALTH_WAIT:-30}"
HTTPS_WAIT="${CLOWDER_INSTALL_HTTPS_WAIT:-120}"
RELEASE_PROTO="${CLOWDER_INSTALL_RELEASE_PROTO:-=https}"
KEPT_SCRIPT="${PREFIX}/install.sh"
UNIT_DIR="${ROOT}/etc/systemd/system"
CADDYFILE="${ROOT}/etc/caddy/Caddyfile"
CADDY_SITE="${ROOT}/etc/caddy/clowder.caddy"
CADDY_IMPORT_MARK="# clowder-site (install.sh)"
CADDY_IMPORT_LINE="import clowder.caddy"
APT_CONF="${ROOT}/etc/apt/apt.conf.d"

# Release key: base64 of the Ed25519 public key (DER SubjectPublicKeyInfo).
# Empty: no key yet, --release-url then needs --sha256. server/scripts/release.sh
# keygen writes it here and into internal/release/key.go (a test keeps them equal).
RELEASE_PUBKEY="MCowBQYDK2VwAyEAJrk0TBsy8FGFNr47sZewn/ORkNrroqieUAwL6xyBTVQ="
OS_RELEASE="${ROOT}/etc/os-release"

info() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
step_marker() { printf '[CLOWDER_STEP:%s]\n' "$1"; }
warn() { printf 'Внимание: %s\n' "$*" >&2; }
die() {
  printf 'Ошибка: %s\n' "$*" >&2
  exit 1
}

json_str() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '"%s"' "$s"
}

# is_public_ipv4 IP: true for a valid, globally routable IPv4 (suitable for
# <ip>.sslip.io + Let's Encrypt; private/loopback/link-local/CGNAT refused).
is_public_ipv4() {
  local ip="$1" a b c d
  [[ "$ip" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  a="${BASH_REMATCH[1]}" b="${BASH_REMATCH[2]}" c="${BASH_REMATCH[3]}" d="${BASH_REMATCH[4]}"
  local oct
  for oct in "$a" "$b" "$c" "$d"; do
    [[ "$oct" == "0" || "$oct" != 0* ]] || return 1
    ((10#$oct <= 255)) || return 1
  done
  ((a == 0 || a == 10 || a == 127 || a >= 224)) && return 1
  ((a == 169 && b == 254)) && return 1
  ((a == 172 && b >= 16 && b <= 31)) && return 1
  ((a == 192 && b == 168)) && return 1
  ((a == 100 && b >= 64 && b <= 127)) && return 1
  return 0
}

detect_public_ipv4() {
  local cand=""
  if [[ -n "${CLOWDER_INSTALL_PUBLIC_IP:-}" ]]; then
    is_public_ipv4 "$CLOWDER_INSTALL_PUBLIC_IP" ||
      die "--domain-auto-sslip: IPv4 «${CLOWDER_INSTALL_PUBLIC_IP}» не публичный (Let's Encrypt не выдаст сертификат для частного/локального IP). Укажите публичный --domain."
    printf '%s\n' "$CLOWDER_INSTALL_PUBLIC_IP"
    return 0
  fi
  cand="$({ ip -4 route get 1.1.1.1 2>/dev/null || true; } | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i + 1); exit}}')"
  if [[ -n "$cand" ]] && is_public_ipv4 "$cand"; then
    printf '%s\n' "$cand"
    return 0
  fi
  if [[ -z "${CLOWDER_INSTALL_NO_IP_LOOKUP:-}" ]] && command -v curl >/dev/null 2>&1; then
    cand="$(curl -fsS --connect-timeout 3 --max-time 5 -4 https://api.ipify.org 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ -n "$cand" ]] && is_public_ipv4 "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  fi
  die "--domain-auto-sslip: не удалось определить публичный IPv4 этого сервера (частный IP/NAT или нет выхода наружу). Укажите --domain ИМЯ."
}

usage() { sed -n '2,/^[^#]/s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"; }

need_root() { [[ "$(id -u)" == 0 ]] || die "запустите через sudo (нужен root)."; }

TMP=""
# CLOWDER_INSTALL_HANDOFF: the folder an older copy handed this (verified)
# script over in, with the program to install (handoff); gone at exit.
HANDOFF="${CLOWDER_INSTALL_HANDOFF:-}"
cleanup() {
  [[ -n "$TMP" && -d "$TMP" ]] && rm -rf "$TMP"
  [[ -n "$HANDOFF" && -d "$HANDOFF" && "$HANDOFF" == */clowder-handoff.* ]] && rm -rf "$HANDOFF"
  return 0
}
trap cleanup EXIT

check_system() {
  [[ -r "$OS_RELEASE" ]] || die "не найден ${OS_RELEASE}."
  # shellcheck disable=SC1090
  . "$OS_RELEASE"
  case "${ID:-}:${VERSION_ID:-}" in
    ubuntu:22.04 | ubuntu:24.04 | debian:12 | debian:13) ;;
    ubuntu:* | debian:*) warn "${PRETTY_NAME:-$ID} не проверялась; поддерживаются Ubuntu 22.04/24.04 и Debian 12/13." ;;
    *) die "нужна Ubuntu или Debian (найдено: ${PRETTY_NAME:-неизвестно})." ;;
  esac
  ARCH="$(dpkg --print-architecture)"
  case "$ARCH" in
    amd64 | arm64) ;;
    *) die "архитектура ${ARCH} не поддерживается (нужна amd64 или arm64)." ;;
  esac
  command -v systemctl >/dev/null || die "нужен systemd."
}

state_get() {
  [[ -r "$STATE" ]] || return 0
  sed -n "s/^$1=//p" "$STATE" | tail -1
}

state_set() {
  local key="$1" value="$2"
  {
    if [[ -r "$STATE" ]]; then grep -v "^${key}=" "$STATE" || true; fi
    printf '%s=%s\n' "$key" "$value"
  } >"${STATE}.tmp"
  chmod 0600 "${STATE}.tmp"
  mv -f "${STATE}.tmp" "$STATE"
}

# Run the program as the service user with the service environment and a
# private umask (files it creates — the database, backups — are 0600).
# S3_CONFIG_TRY: install.sh s3 tries new settings before they replace the old.
S3_CONFIG_TRY=""
as_service() { as_program "$BIN" "$@"; }

# as_program BIN ARGS…: the same with another program (rollback asks the
# previous one before it is put in place).
# Only the commands that upload or report on S3 get the group of the key —
# once it exists: installs before it have none until make_s3_dir (runuser
# refuses an unknown group, and the pre-update backup runs before that).
as_program() {
  local bin="$1" supp=""
  shift
  case "${1:-}" in
    backup | s3-check | status | doctor) getent group "$S3_GROUP" >/dev/null 2>&1 && supp="$S3_GROUP" ;;
  esac
  runuser -u "$SVC_USER" ${supp:+-g "$SVC_USER" -G "$supp"} -- env CLOWDER_DATA="$DATA" CLOWDER_LISTEN="$LISTEN" CLOWDER_URL="$(state_get url)" CLOWDER_S3_CONFIG="${S3_CONFIG_TRY:-$S3_ENV}" \
    /bin/sh -c 'umask 077 && exec "$@"' sh "$bin" "$@"
}

# Tighten database files created before the service umask applied.
tighten_data() {
  find "$DATA" -maxdepth 2 -type f -name 'clowder.db*' -exec chmod 0600 {} + 2>/dev/null || true
}

# --- новая программа: из файла или из релиза с проверкой суммы ---------------

NEW_BIN=""
NEW_VERSION=""

# check_source BINARY RELEASE_URL SHA256: before any change. A release and its
# SHA256SUMS come from one host, so whoever controls the host can swap both:
# the downloaded program is run (as root, for "version") only after SHA256SUMS
# checks against the release key, or against a hash that came another way (L19).
check_source() {
  local binary="$1" release_url="$2" sha256="$3"
  if [[ -n "$binary" && -n "$release_url" ]]; then
    die "укажите что-то одно: --binary или --release-url."
  fi
  [[ -n "$binary" || -n "$release_url" ]] || die "укажите --binary ФАЙЛ или --release-url URL."
  if [[ -n "$sha256" && ! "$sha256" =~ ^[0-9a-fA-F]{64}$ ]]; then
    die "--sha256: нужна сумма SHA-256 из 64 шестнадцатеричных знаков."
  fi
  [[ -n "$release_url" ]] || return 0
  if [[ -z "$RELEASE_PUBKEY" ]]; then
    [[ -n "$sha256" ]] || die "в этом install.sh нет ключа релизов, подпись не проверить: --release-url только вместе с --sha256 из другого источника (своя сборка, сообщение автора) или ставьте свою сборку через --binary."
  else
    need_openssl3
  fi
}

need_openssl3() {
  local v
  v="$(openssl version 2>/dev/null || true)"
  [[ "$v" =~ ^OpenSSL\ [3-9]\. ]] || die "для проверки подписи релиза нужен OpenSSL 3 (найдено: ${v:-нет}): apt install openssl"
}

download() { curl -fsSL --proto "$RELEASE_PROTO" -o "$2" "$1"; }

# program_has BIN TEXT ARGS…: the output of BIN ARGS mentions TEXT. Captured
# first: "| grep -q" may exit early, kill the program with SIGPIPE and, under
# pipefail, turn a match into a failure.
program_has() {
  local bin="$1" text="$2" out
  shift 2
  out="$("$bin" "$@" 2>&1 || true)"
  [[ "$out" == *"$text"* ]]
}

# version_lt A B: version A is older than B (X.Y.Z; anything else: no).
version_lt() {
  local a="$1" b="$2" i x y
  [[ "$a" =~ ^[0-9]+(\.[0-9]+)*$ && "$b" =~ ^[0-9]+(\.[0-9]+)*$ ]] || return 1
  for i in 1 2 3; do
    x="$(printf '%s' "$a" | cut -d. -f"$i")"
    y="$(printf '%s' "$b" | cut -d. -f"$i")"
    ((10#${x:-0} < 10#${y:-0})) && return 0
    ((10#${x:-0} > 10#${y:-0})) && return 1
  done
  return 1
}

file_sum() { sha256sum "$1" | awk '{print $1}'; }

# listed_sum NAME SUMS: the hash on the one line for NAME ("<hex>  NAME" or
# "<hex> *NAME"); nothing if there is no such line or more than one.
listed_sum() {
  awk -v n="$1" '$2 == n || $2 == "*" n {c++; s = $1} END {if (c == 1) print s}' "$2"
}

# key_fingerprint: hex SHA-256 of the key's DER form, as clowder-server and
# release.sh print it.
key_fingerprint() {
  printf '%s' "$RELEASE_PUBKEY" | openssl base64 -d -A | openssl dgst -sha256 -r | awk '{print $1}'
}

# verify_signature DIR: DIR/SHA256SUMS.sig is the release key's signature of DIR/SHA256SUMS.
verify_signature() {
  local dir="$1"
  printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$RELEASE_PUBKEY" >"${dir}/release-key.pem"
  openssl pkeyutl -verify -pubin -inkey "${dir}/release-key.pem" -rawin \
    -in "${dir}/SHA256SUMS" -sigfile "${dir}/SHA256SUMS.sig" >/dev/null 2>&1
}

# check_installed_trust DIR NAME…: the program that runs now checks with its
# own copy of the release key too, so an install.sh that trusts another key
# (a key change, a script from elsewhere) cannot bring in a release signed by
# it. This cannot stop a script written by an attacker (it would skip the
# call): that is why updates run the verified copy /opt/clowder/install.sh.
check_installed_trust() {
  local dir="$1" rc=0
  shift
  [[ -x "$BIN" ]] || return 0
  program_has "$BIN" verify-release help || return 0
  "$BIN" verify-release "$dir" "$@" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) info "Подпись признана и установленной программой ($("$BIN" version))" ;;
    3) info "В установленной программе ключа релизов нет: подпись проверена ключом из install.sh." ;;
    *) die "установленная программа ($("$BIN" version)) не признаёт подпись этого релиза: её ключ релизов другой. Не устанавливаю. Если ключ релизов действительно сменился, поставьте программу через --binary, сверив её сумму по другому каналу." ;;
  esac
}

# VERIFIED_SCRIPT: the install.sh to keep as /opt/clowder/install.sh — the
# release's own when its signature was checked, otherwise the running one.
VERIFIED_SCRIPT=""
RELEASE_VERSION=""

fetch_binary() {
  local binary="$1" release_url="$2" sha256="$3"
  TMP="$(mktemp -d)"
  VERIFIED_SCRIPT="${BASH_SOURCE[0]}"
  if [[ -n "$binary" ]]; then
    [[ -f "$binary" ]] || die "файл ${binary} не найден."
    cp "$binary" "${TMP}/clowder-server"
  else
    local name="clowder-server-linux-${ARCH}" base="${release_url%/}" want f
    info "Скачиваю ${base}/${name}"
    download "${base}/${name}" "${TMP}/${name}" || die "не удалось скачать ${name}."
    if [[ -n "$RELEASE_PUBKEY" ]]; then
      download "${base}/SHA256SUMS" "${TMP}/SHA256SUMS" || die "не удалось скачать SHA256SUMS."
      if download "${base}/SHA256SUMS.sig" "${TMP}/SHA256SUMS.sig"; then
        # A bad signature means tampering: no --sha256 excuses it.
        verify_signature "$TMP" ||
          die "подпись SHA256SUMS неверна (ключ релизов $(key_fingerprint)): файлы изменены или подписаны чужим ключом. Не устанавливаю."
        info "Подпись SHA256SUMS верна (ключ релизов $(key_fingerprint))"
        mkdir "${TMP}/release"
        download "${base}/install.sh" "${TMP}/release/install.sh" || die "не удалось скачать install.sh релиза."
        download "${base}/RELEASE" "${TMP}/release/RELEASE" || die "не удалось скачать RELEASE."
        mv "${TMP}/${name}" "${TMP}/release/${name}"
        cp "${TMP}/SHA256SUMS" "${TMP}/SHA256SUMS.sig" "${TMP}/release/"
        check_installed_trust "${TMP}/release" "$name" install.sh RELEASE
        for f in "$name" install.sh RELEASE; do
          want="$(listed_sum "$f" "${TMP}/SHA256SUMS")"
          [[ -n "$want" ]] || die "в подписанном SHA256SUMS нет одной строки для ${f}."
          [[ "$(file_sum "${TMP}/release/${f}")" == "$want" ]] || die "${f} не совпадает с подписанным SHA256SUMS: не устанавливаю."
        done
        RELEASE_VERSION="$(sed -n 's/^version=//p' "${TMP}/release/RELEASE" | head -1)"
        [[ -n "$RELEASE_VERSION" ]] || die "в RELEASE нет version=."
        VERIFIED_SCRIPT="${TMP}/release/install.sh"
        mv "${TMP}/release/${name}" "${TMP}/${name}"
      else
        [[ -n "$sha256" ]] || die "у релиза нет подписи (SHA256SUMS.sig): не устанавливаю. Неподписанный релиз — только с --sha256 из другого источника."
        warn "у релиза нет подписи SHA256SUMS.sig — проверяю только --sha256."
      fi
    fi
    mv "${TMP}/${name}" "${TMP}/clowder-server"
  fi
  if [[ -n "$sha256" ]]; then
    local got
    got="$(file_sum "${TMP}/clowder-server")"
    sha256="$(printf '%s' "$sha256" | tr 'A-F' 'a-f')"
    [[ "$got" == "$sha256" ]] || die "SHA-256 программы ${got} не равна --sha256 ${sha256}: не устанавливаю."
    info "SHA-256 совпала с --sha256"
  fi
  chmod 0755 "${TMP}/clowder-server"
  NEW_VERSION="$("${TMP}/clowder-server" version 2>/dev/null)" || die "программа не запускается на этой системе (архитектура ${ARCH}?)."
  NEW_BIN="${TMP}/clowder-server"
  # The signed RELEASE names the version: an older genuine program served
  # under a new name is caught here (and by the downgrade check in update).
  if [[ -n "$RELEASE_VERSION" && "$RELEASE_VERSION" != "$NEW_VERSION" ]]; then
    die "подписанный RELEASE называет версию ${RELEASE_VERSION}, а программа — ${NEW_VERSION}: не устанавливаю."
  fi
  if [[ -n "$release_url" && "${release_url%/}" =~ server-v([0-9][0-9.]*)$ && "${BASH_REMATCH[1]}" != "$NEW_VERSION" ]]; then
    die "адрес релиза — server-v${BASH_REMATCH[1]}, а программа — ${NEW_VERSION}: не устанавливаю."
  fi
  info "Программа: clowder-server ${NEW_VERSION}"
}

# keep_script: the verified install.sh becomes /opt/clowder/install.sh (a
# new file, renamed into place: the copy that runs now may be this one).
keep_script() {
  [[ -n "$VERIFIED_SCRIPT" && -f "$VERIFIED_SCRIPT" ]] || {
    warn "копия install.sh не сохранена (скрипт пришёл не файлом): обновляйте скриптом из релиза, проверив его."
    return 0
  }
  [[ "$VERIFIED_SCRIPT" -ef "$KEPT_SCRIPT" ]] && return 0
  install -m 0700 -o root -g root "$VERIFIED_SCRIPT" "${KEPT_SCRIPT}.new"
  mv -f "${KEPT_SCRIPT}.new" "$KEPT_SCRIPT"
}

# hint_kept_script: an update not run by the kept copy trusts the script
# downloaded now; say how to do better.
hint_kept_script() {
  [[ -z "$HANDOFF" ]] || return 0
  if [[ -f "$KEPT_SCRIPT" ]] && ! [[ "${BASH_SOURCE[0]}" -ef "$KEPT_SCRIPT" ]]; then
    info "Совет: обновляйте проверенной копией — sudo bash ${KEPT_SCRIPT} update … (скачанному заново скрипту верить не на чем)."
  fi
}

# --- проверки ------------------------------------------------------------------

wait_http() {
  local url="$1" seconds="$2" i
  for ((i = 0; i < seconds; i++)); do
    if curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

local_ok() { wait_http "http://${LISTEN}/v1/info" "$HEALTH_WAIT"; }

# start_again: the service back after a step was refused or undone; the
# message that follows says it runs, so wait for it to answer.
start_again() {
  systemctl start "$SERVICE" || true
  local_ok || warn "служба не отвечает на ${LISTEN}: journalctl -u ${SERVICE} -n 50"
}

check_ports() {
  local port line
  for port in 80 443; do
    line="$(ss -ltnpH "( sport = :${port} )" 2>/dev/null | head -1)"
    if [[ -n "$line" && "$line" != *caddy* ]]; then
      die "порт ${port} занят другой программой: ${line}"
    fi
  done
}

check_dns() {
  local domain="$1" ip resolved
  # getent exits 2 for an unknown name: with pipefail that must not end the
  # install, it is what the warning below is for.
  ip="$({ ip -4 route get 1.1.1.1 2>/dev/null || true; } | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')"
  resolved="$({ getent ahostsv4 "$domain" 2>/dev/null || true; } | awk '{print $1}' | sort -u | tr '\n' ' ')"
  if [[ -z "$resolved" ]]; then
    warn "домен ${domain} не находится в DNS: Let's Encrypt не выдаст сертификат."
  elif [[ -n "$ip" && " ${resolved}" != *" ${ip} "* ]]; then
    warn "домен ${domain} указывает на ${resolved}, а у этого сервера ${ip}. Если сервер за NAT — это нормально."
  else
    info "DNS: ${domain} → ${resolved}"
  fi
}

# caddyfile_foreign: the Caddyfile serves someone else's sites — it exists,
# was not written by install.sh and is not the one from the caddy package.
# Such a file is kept: Clowder goes to clowder.caddy and one import line (L16).
caddyfile_foreign() {
  [[ -f "$CADDYFILE" ]] || return 1
  grep -q '# clowder-server' "$CADDYFILE" && return 1
  local package_md5
  package_md5="$({ dpkg-query -W -f='${Conffiles}\n' caddy 2>/dev/null || true; } | awk '$1 == "/etc/caddy/Caddyfile" {print $2}')"
  [[ -n "$package_md5" && "$(md5sum "$CADDYFILE" | awk '{print $1}')" == "$package_md5" ]] && return 1
  return 0
}

check_caddyfile() {
  if caddyfile_foreign; then
    info "Caddy: в ${CADDYFILE} уже есть сайты — оставлю их, Clowder добавлю файлом ${CADDY_SITE} и строкой «${CADDY_IMPORT_LINE}»."
  fi
}

# --- части установки -------------------------------------------------------------

install_packages() {
  step "Пакеты"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq </dev/null
  apt-get install -y -qq curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https </dev/null >/dev/null
  if ! command -v caddy >/dev/null; then
    info "Ставлю Caddy из официального репозитория"
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' |
      gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' >/etc/apt/sources.list.d/caddy-stable.list
    chmod 0644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq </dev/null
    apt-get install -y -qq caddy </dev/null >/dev/null
  fi
  info "Caddy $(caddy version | awk '{print $1}')"
  setup_auto_upgrades
}

# Caddy faces the internet over TLS, but comes from its own repository, which
# unattended-upgrades leaves alone by default: allow its origin (L28).
setup_auto_upgrades() {
  local pkg
  pkg="$(dpkg-query -W -f='${Status}' unattended-upgrades 2>/dev/null || true)"
  if [[ "$pkg" != *"ok installed"* ]]; then
    apt-get install -y -qq unattended-upgrades </dev/null >/dev/null || return 1
  fi
  install -d -m 0755 "$APT_CONF" || return 1
  cat >"${APT_CONF}/51clowder-unattended" <<'EOF' || return 1
// clowder-server (install.sh): security and bug fixes for Caddy too.
Unattended-Upgrade::Origins-Pattern { "origin=cloudsmith/caddy/stable"; };
EOF
  if [[ ! -f "${APT_CONF}/20auto-upgrades" ]]; then
    printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' >"${APT_CONF}/20auto-upgrades"
  elif grep -q 'Unattended-Upgrade "0"' "${APT_CONF}/20auto-upgrades"; then
    warn "автообновления выключены в ${APT_CONF}/20auto-upgrades: Caddy и система не получат исправлений сами."
  fi
  systemctl enable --now apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
  info "Автообновления: система и Caddy (unattended-upgrades)"
}

create_user_and_dirs() {
  step "Пользователь и папки"
  if ! id "$SVC_USER" >/dev/null 2>&1; then
    useradd --system --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin "$SVC_USER"
    info "Создан пользователь ${SVC_USER}"
  fi
  install -d -m 0755 "${PREFIX}/bin"
  install -d -m 0700 -o "$SVC_USER" -g "$SVC_USER" "$DATA" "${DATA}/backups"
  install -d -m 0750 -o root -g "$SVC_USER" "$ETC"
  make_s3_dir
}

# make_s3_dir: the key folder exists before serve starts, so serve's unit
# hides it even when the key comes later; a key file of 0.2.2–0.2.4 moves in.
# This and write_wrapper, write_units return 1 on any failure: update runs
# them inside a condition, where set -e does not stop them (R2-7).
make_s3_dir() {
  if ! getent group "$S3_GROUP" >/dev/null 2>&1; then
    groupadd --system "$S3_GROUP" || return 1
  fi
  install -d -m 0750 -o root -g "$S3_GROUP" "$S3_DIR" || return 1
  # A folder (and key) of 0.3.x belongs to the group clowder: hand it over.
  chown root:"$S3_GROUP" "$S3_DIR" || return 1
  chmod 0750 "$S3_DIR" || return 1
  if [[ -f "${ETC}/s3.env" && ! -e "$S3_ENV" ]]; then
    mv "${ETC}/s3.env" "$S3_ENV" || return 1
    info "Настройки S3 перенесены в ${S3_ENV}"
  fi
  if [[ -f "$S3_ENV" ]]; then
    chown root:"$S3_GROUP" "$S3_ENV" || return 1
    chmod 0640 "$S3_ENV" || return 1
  fi
}

# put_file PATH: stdin into PATH, whole or not at all.
put_file() {
  if cat >"${1}.new" && mv -f "${1}.new" "$1"; then return 0; fi
  rm -f "${1}.new"
  return 1
}

write_env() {
  local url="$1"
  cat >"$ENV_FILE" <<EOF
# clowder-server: настройки службы (install.sh)
CLOWDER_DATA=${DATA}
CLOWDER_LISTEN=${LISTEN}
CLOWDER_URL=${url}
EOF
  chown root:"$SVC_USER" "$ENV_FILE"
  chmod 0640 "$ENV_FILE"
}

install_program() {
  install -m 0755 -o root -g root "$NEW_BIN" "$BIN"
  write_wrapper
}

write_wrapper() {
  install -d -m 0755 "$(dirname "$WRAPPER")" || return 1
  put_file "$WRAPPER" <<EOF || return 1
#!/bin/sh
# clowder-server: команды от имени пользователя ${SVC_USER} (install.sh)
set -a
. ${ENV_FILE}
set +a
umask 077
CLOWDER_S3_CONFIG="\${CLOWDER_S3_CONFIG:-${S3_ENV}}"
export CLOWDER_S3_CONFIG
# Only these commands read the S3 key: they alone get its group (if it exists).
supp=""
case "\${1:-}" in
  backup|s3-check|status|doctor) getent group ${S3_GROUP} >/dev/null 2>&1 && supp="-g ${SVC_USER} -G ${S3_GROUP}" ;;
esac
if [ "\$(id -u)" = 0 ]; then
  exec runuser -u ${SVC_USER} \$supp -- env CLOWDER_DATA="\$CLOWDER_DATA" CLOWDER_URL="\$CLOWDER_URL" CLOWDER_LISTEN="\$CLOWDER_LISTEN" CLOWDER_S3_CONFIG="\$CLOWDER_S3_CONFIG" /bin/sh -c 'umask 077 && exec "\$@"' sh ${BIN} "\$@"
fi
exec ${BIN} "\$@"
EOF
  chmod 0755 "$WRAPPER" || return 1
}

HARDENING="NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictNamespaces=yes
RestrictRealtime=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
SystemCallArchitectures=native
SystemCallFilter=@system-service
CapabilityBoundingSet=
AmbientCapabilities=
UMask=0077
ReadWritePaths=${DATA}"

# Memory caps for the service: 60 % of RAM (256 MiB to 2 GiB); the Go
# runtime collects garbage at 75 % of the cap (GOMEMLIMIT), before systemd
# would kill the service.
memory_limits() {
  local total_kib=1048576 max_mib
  if [[ -r /proc/meminfo ]]; then
    total_kib="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
  fi
  max_mib=$((total_kib * 60 / 100 / 1024))
  if ((max_mib < 256)); then max_mib=256; fi
  if ((max_mib > 2048)); then max_mib=2048; fi
  MEMORY_MAX="${max_mib}M"
  GO_MEMLIMIT="$((max_mib * 75 / 100))MiB"
}

write_units() {
  step "Службы systemd"
  install -d -m 0755 "$UNIT_DIR" || return 1
  memory_limits
  put_file "${UNIT_DIR}/${SERVICE}.service" <<EOF || return 1
[Unit]
Description=Clowder project server
Documentation=https://github.com/cipheroute/clowder-ssh/tree/main/server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SVC_USER}
Group=${SVC_USER}
EnvironmentFile=${ENV_FILE}
ExecStart=${BIN} serve
Restart=always
RestartSec=3
LimitNOFILE=65536
MemoryMax=${MEMORY_MAX}
Environment=GOMEMLIMIT=${GO_MEMLIMIT}
${HARDENING}
# The S3 key is for the backup command only.
InaccessiblePaths=-${S3_DIR}

[Install]
WantedBy=multi-user.target
EOF
  put_file "${UNIT_DIR}/clowder-backup.service" <<EOF || return 1
[Unit]
Description=Clowder server backup (VACUUM INTO, keeps 14)

[Service]
Type=oneshot
User=${SVC_USER}
Group=${SVC_USER}
# The S3 key's group: serve does not have it.
SupplementaryGroups=${S3_GROUP}
EnvironmentFile=${ENV_FILE}
# With this file the snapshot also goes to S3/B2 (install.sh s3).
Environment=CLOWDER_S3_CONFIG=${S3_ENV}
ExecStart=${BIN} backup --keep 14
${HARDENING}
EOF
  put_file "${UNIT_DIR}/clowder-backup.timer" <<EOF || return 1
[Unit]
Description=Nightly Clowder server backup

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload || return 1
}

caddy_site_block() {
  local domain="$1" email="$2"
  cat <<EOF
${domain} {
EOF
  if [[ -n "$email" ]]; then
    printf '\ttls %s\n' "$email"
  fi
  cat <<EOF
	request_body {
		max_size 100MB
	}
	reverse_proxy ${LISTEN} {
		# SSE (/v1/events): send every event at once.
		flush_interval -1
	}
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "no-referrer"
		-Server
	}
}
EOF
}

# write_caddyfile checks the new configuration before it replaces the live one
# (L15): on any failure the files Caddy reads stay as they were.
write_caddyfile() {
  local domain="$1" email="$2" new="${CADDYFILE}.new" site_prev="" foreign=0 err
  step "Caddy и HTTPS"
  install -d -m 0755 "$(dirname "$CADDYFILE")"
  if caddyfile_foreign; then foreign=1; fi
  if ((foreign)); then
    if [[ -f "$CADDY_SITE" ]]; then
      site_prev="${CADDY_SITE}.prev"
      cp -p "$CADDY_SITE" "$site_prev"
    fi
    {
      echo "# clowder-server site (install.sh), imported from ${CADDYFILE##*/}"
      caddy_site_block "$domain" "$email"
    } >"$CADDY_SITE"
    chmod 0644 "$CADDY_SITE"
    {
      cat "$CADDYFILE"
      if ! grep -qxF "$CADDY_IMPORT_LINE" "$CADDYFILE"; then
        if [[ -s "$CADDYFILE" && -n "$(tail -c1 "$CADDYFILE")" ]]; then echo; fi
        printf '%s\n%s\n' "$CADDY_IMPORT_MARK" "$CADDY_IMPORT_LINE"
      fi
    } >"$new"
  else
    {
      echo "# clowder-server (install.sh)"
      if [[ -n "$email" ]]; then
        printf '{\n\temail %s\n}\n\n' "$email"
      fi
      caddy_site_block "$domain" ""
    } >"$new"
  fi
  chmod 0644 "$new"
  if ! err="$(caddy validate --config "$new" --adapter caddyfile 2>&1)"; then
    rm -f "$new"
    if ((foreign)); then
      if [[ -n "$site_prev" ]]; then mv -f "$site_prev" "$CADDY_SITE"; else rm -f "$CADDY_SITE"; fi
    fi
    die "Caddy не принял новую конфигурацию, ${CADDYFILE} не тронут: $(printf '%s\n' "$err" | tail -n 2)
Исправьте причину и запустите install ещё раз."
  fi
  rm -f "${CADDY_SITE}.prev"
  # The package's own Caddyfile is replaced; uninstall puts it back.
  if ((!foreign)) && [[ -f "$CADDYFILE" && ! -f "${CADDYFILE}.orig-clowder" ]] && ! grep -q '# clowder-server' "$CADDYFILE"; then
    cp -p "$CADDYFILE" "${CADDYFILE}.orig-clowder"
  fi
  mv -f "$new" "$CADDYFILE"
  systemctl enable caddy >/dev/null 2>&1
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
}

open_firewall() {
  if ! command -v ufw >/dev/null; then
    warn "ufw не установлен: откройте вручную порты 80 и 443 (и 22 для SSH)."
    return
  fi
  ufw allow 22/tcp </dev/null >/dev/null
  ufw allow 80/tcp </dev/null >/dev/null
  ufw allow 443/tcp </dev/null >/dev/null
  ufw allow 443/udp </dev/null >/dev/null
  local ufw_state
  ufw_state="$(ufw status 2>/dev/null || true)"
  if grep -q '^Status: active' <<<"$ufw_state"; then
    info "ufw: открыты 22, 80, 443"
  else
    warn "ufw выключен: правила для 22, 80 и 443 добавлены, но не действуют. Включите: ufw enable"
  fi
}

# --- команды ------------------------------------------------------------------------

cmd_install() {
  local domain="" auto_sslip=0 non_interactive=0 email="" binary="" release_url="" sha256="" code_file=""
  while (($# > 0)); do
    case "$1" in
      --domain) domain="${2:-}"; shift ;;
      --domain-auto-sslip) auto_sslip=1 ;;
      --non-interactive) non_interactive=1 ;;
      --email) email="${2:-}"; shift ;;
      --binary) binary="${2:-}"; shift ;;
      --release-url) release_url="${2:-}"; shift ;;
      --sha256) sha256="${2:-}"; shift ;;
      --setup-code-file) code_file="${2:-}"; shift ;;
      *) die "неизвестный параметр $1 (см. --help)" ;;
    esac
    shift
  done
  if ((non_interactive)); then
    export DEBIAN_FRONTEND=noninteractive
  fi
  step_marker preflight
  need_root
  check_system
  if ((auto_sslip)) && [[ -n "$domain" ]]; then
    die "укажите что-то одно: --domain или --domain-auto-sslip."
  fi
  if ((auto_sslip)); then
    local pub_ip
    pub_ip="$(detect_public_ipv4)"
    domain="${pub_ip//./-}.sslip.io"
    info "Домен (auto-sslip): ${domain}"
  fi
  [[ "$domain" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ && "$domain" == *.* ]] ||
    die "нужен --domain (DNS-имя этого сервера; без своего домена используйте --domain-auto-sslip или <ip-через-дефисы>.sslip.io)."
  # No spaces, braces, quotes or backquotes: the address goes into the Caddyfile.
  # shellcheck disable=SC2016 # the backquote is a character to refuse
  local email_re='^[^[:space:]{}"`\]+@[^[:space:]{}"`\]+\.[^[:space:]{}"`\]+$'
  [[ -z "$email" || "$email" =~ $email_re ]] || die "--email: неверный адрес."
  check_source "$binary" "$release_url" "$sha256"
  # An install that stopped half way (install_incomplete=1) may be run again.
  if [[ -x "$BIN" && "$(state_get install_incomplete)" != 1 ]]; then
    die "Clowder server уже установлен ($("$BIN" version)). Для новой версии: install.sh update."
  fi
  check_ports
  check_dns "$domain"
  check_caddyfile

  step_marker install
  fetch_binary "$binary" "$release_url" "$sha256"

  install_packages
  create_user_and_dirs
  state_set install_incomplete 1
  local url="https://${domain}"
  write_env "$url"
  install_program
  state_set domain "$domain"
  state_set url "$url"
  state_set version "$NEW_VERSION"
  write_units
  # A rerun finds the service of the failed install running; migrate needs it stopped.
  systemctl stop "$SERVICE" >/dev/null 2>&1 || true
  as_service migrate >/dev/null
  tighten_data

  step "Запуск"
  # restart, not "enable --now": a rerun after a failed install must start
  # the program it has just put in place.
  systemctl enable "$SERVICE" >/dev/null 2>&1
  systemctl restart "$SERVICE"
  systemctl enable --now clowder-backup.timer >/dev/null 2>&1
  local_ok || die "служба не отвечает на ${LISTEN}: journalctl -u ${SERVICE} -n 50"
  info "Служба отвечает на ${LISTEN}"

  step_marker https
  write_caddyfile "$domain" "$email"
  open_firewall
  info "Жду сертификат и https://${domain}/v1/info (до 2 минут)…"
  if wait_http "https://${domain}/v1/info" "$HTTPS_WAIT"; then
    info "HTTPS работает: https://${domain}"
  else
    warn "https://${domain} пока не отвечает. Смотрите: journalctl -u caddy -n 50 (DNS, порты 80/443)."
  fi

  step "Код первого входа"
  if [[ -n "$code_file" ]]; then
    # The service user writes into its own folder; root moves the file.
    # --out refuses an existing file: clear what an interrupted install left.
    rm -f "${DATA}/.setup-code"
    as_service setup-code --role admin --url "$url" --out "${DATA}/.setup-code" >/dev/null
    install -m 0600 -o root -g root "${DATA}/.setup-code" "$code_file"
    rm -f "${DATA}/.setup-code"
    info "Одноразовый код админа (24 ч) записан в ${code_file}."
  else
    as_service setup-code --role admin --url "$url"
  fi
  keep_script
  state_set install_incomplete 0
  step_marker ready
  cat <<EOF

Готово: Clowder server ${NEW_VERSION} на https://${domain}
  Состояние:        sudo bash install.sh status   (или: clowder-server status)
  Код входа:        sudo clowder-server setup-code   (участник; админ: --role admin)
  Бэкапы:           ${DATA}/backups (каждую ночь в 03:30, 14 последних)
  Обновление:       sudo bash ${KEPT_SCRIPT} update --binary ФАЙЛ | --release-url URL
EOF
}

# restore_data SNAPSHOT [FLAG…]: return the database to a snapshot (service
# stopped). The backup timer is paused so it cannot snapshot a half-restored
# folder; on failure the live database is untouched (clowder-server restore
# is atomic).
restore_data() {
  local backup="$1" rc=0
  shift
  systemctl stop clowder-backup.timer clowder-backup.service 2>/dev/null || true
  as_service restore "$@" "$backup" || rc=$?
  systemctl start clowder-backup.timer 2>/dev/null || true
  if ((rc != 0)); then
    warn "не удалось вернуть базу из ${backup}: текущая база не тронута."
    return 1
  fi
}

# handoff ALLOW_DOWNGRADE: the verified install.sh (the release's, or
# --script) does this update itself, from the start, with the checked
# program: units, wrapper and folders come from it in this run, not one
# update later (R2-11). It runs as a child, not exec'd: this run's exit trap
# removes the folder even when that script is older and knows nothing of
# it; this run has refused a downgrade before (an older script may not).
handoff() {
  local allow="$1" dir sum
  dir="$(mktemp -d "${TMPDIR:-/tmp}/clowder-handoff.XXXXXX")"
  cp "$VERIFIED_SCRIPT" "${dir}/install.sh"
  cp "$NEW_BIN" "${dir}/clowder-server"
  chmod 0700 "${dir}/install.sh"
  chmod 0755 "${dir}/clowder-server"
  sum="$(file_sum "${dir}/clowder-server")"
  rm -rf "$TMP"
  TMP=""
  HANDOFF="$dir"
  info "Обновление продолжает проверенный install.sh${RELEASE_VERSION:+ релиза ${RELEASE_VERSION}}."
  local rc=0
  if ((allow)); then
    CLOWDER_INSTALL_HANDOFF="$dir" bash "${dir}/install.sh" update --binary "${dir}/clowder-server" --sha256 "$sum" --allow-downgrade || rc=$?
  else
    CLOWDER_INSTALL_HANDOFF="$dir" bash "${dir}/install.sh" update --binary "${dir}/clowder-server" --sha256 "$sum" || rc=$?
  fi
  exit "$rc"
}

# finish_update VERSION: the program of an update is in place, but the
# update stopped before it was done (units, start): finish it instead of
# saying there is nothing to do with the service stopped (R2-7).
finish_update() {
  local version="$1" prev_version snap
  step "Эта версия (${version}) уже на месте, но обновление не закончено: дописываю службы и запускаю"
  systemctl stop "$SERVICE" || true
  { make_s3_dir && write_wrapper && write_units >/dev/null; } || die "не удалось записать службы и обёртку (место? df -h)."
  if ! { as_service migrate >/dev/null && tighten_data && systemctl start "$SERVICE" && local_ok; }; then
    die "служба ${version} не запускается: journalctl -u ${SERVICE} -n 100."
  fi
  if [[ -f "${BIN}.old" ]]; then
    prev_version="$("${BIN}.old" version 2>/dev/null || true)"
    mv -f "${BIN}.old" "$PREV"
    state_set prev_version "$prev_version"
    # The interrupted run took its snapshot just before the copy.
    snap="$(find "${DATA}/backups" -maxdepth 1 -name 'pre-update-*.db' 2>/dev/null | sort | tail -1)"
    [[ -z "$snap" ]] || state_set pre_update_backup "$snap"
  fi
  state_set version "$version"
  keep_script
  info "Готово: ${version} работает."
}

cmd_update() {
  local binary="" release_url="" sha256="" allow_downgrade=0 script=""
  while (($# > 0)); do
    case "$1" in
      --binary) binary="${2:-}"; shift ;;
      --release-url) release_url="${2:-}"; shift ;;
      --sha256) sha256="${2:-}"; shift ;;
      --script) script="${2:-}"; shift ;;
      --allow-downgrade) allow_downgrade=1 ;;
      *) die "неизвестный параметр $1 (см. --help)" ;;
    esac
    shift
  done
  need_root
  check_system
  check_source "$binary" "$release_url" "$sha256"
  if [[ -n "$script" ]]; then
    [[ -n "$binary" ]] || die "--script — только с --binary: у релиза свой проверенный install.sh."
    [[ -f "$script" ]] || die "файл ${script} не найден."
  fi
  [[ -x "$BIN" ]] || die "Clowder server не установлен: install.sh install."
  local old_version
  old_version="$("$BIN" version)"
  fetch_binary "$binary" "$release_url" "$sha256"
  [[ -z "$script" ]] || VERIFIED_SCRIPT="$script"
  # Before any handoff: the verified script may be an older one.
  if version_lt "$NEW_VERSION" "$old_version" && ((allow_downgrade == 0)); then
    die "это откат ${old_version} → ${NEW_VERSION}, а не обновление: не устанавливаю. Вернуться к прежней версии — install.sh rollback; сознательно ставить старую — --allow-downgrade."
  fi
  if ! [[ "$VERIFIED_SCRIPT" -ef "${BASH_SOURCE[0]}" ]]; then
    handoff "$allow_downgrade"
  fi
  if [[ "$NEW_VERSION" == "$old_version" ]] && cmp -s "$NEW_BIN" "$BIN"; then
    if [[ -f "${BIN}.old" ]] || ! systemctl is-active --quiet "$SERVICE"; then
      finish_update "$old_version"
      return 0
    fi
    info "Эта версия (${old_version}) уже установлена. Ничего не меняю."
    keep_script
    return 0
  fi

  # Stop first, then snapshot: a write acknowledged before the stop is in the
  # snapshot, so an automatic rollback cannot lose it (L17).
  step "Остановка и бэкап перед обновлением"
  systemctl stop "$SERVICE"
  # The pre-update snapshot stays local: an upload would lengthen the downtime.
  local backup no_s3=""
  if program_has "$BIN" -no-s3 backup -h; then no_s3=--no-s3; fi
  if ! backup="$(as_service backup --prefix pre-update --keep 5 ${no_s3:+"$no_s3"})"; then
    systemctl start "$SERVICE" || true
    die "бэкап перед обновлением не удался — служба снова запущена, обновление отменено."
  fi
  info "$backup"

  step "Обновление ${old_version} → ${NEW_VERSION}"
  # The new program is put beside the old one and renamed over it whole;
  # until the start every step is undone on failure, the old program comes
  # back and runs (R2-7). Script improvements reach existing installs:
  # wrapper, units, key folder.
  local swapped=0
  if ! { cp -p "$BIN" "${BIN}.old" &&
    install -m 0755 -o root -g root "$NEW_BIN" "${BIN}.new" && mv -f "${BIN}.new" "$BIN" && swapped=1 &&
    make_s3_dir && write_wrapper && write_units >/dev/null; }; then
    rm -f "${BIN}.new"
    if ((swapped)); then mv -f "${BIN}.old" "$BIN"; else rm -f "${BIN}.old"; fi
    start_again
    die "не удалось поставить программу или службы (место? df -h): работает ${old_version}."
  fi
  if as_service migrate >/dev/null && tighten_data && systemctl start "$SERVICE" && local_ok; then
    # Only a working update becomes the rollback point (M8).
    mv -f "${BIN}.old" "$PREV"
    state_set pre_update_backup "$backup"
    state_set prev_version "$old_version"
    state_set version "$NEW_VERSION"
    keep_script
    # Installs made before L28 get automatic updates for Caddy too.
    setup_auto_upgrades || warn "не удалось настроить автообновления (unattended-upgrades): обновляйте Caddy вручную (apt upgrade)."
    hint_kept_script
    info "Готово: ${NEW_VERSION} работает. Откат: sudo bash install.sh rollback"
    return 0
  fi

  warn "новая версия не запустилась — возвращаю ${old_version}"
  systemctl stop "$SERVICE" || true
  mv -f "${BIN}.old" "$BIN"
  # Keep the database if the old program still opens it (same schema): a
  # restore would change the instanceId and make every client ask.
  if as_service migrate >/dev/null 2>&1; then
    info "База совместима с ${old_version} — оставляю как есть (бэкап: ${backup})."
  else
    info "Возвращаю базу из ${backup}."
    if ! restore_data "$backup"; then
      warn "Освободите место (df -h ${DATA}) и выполните: sudo clowder-server restore ${backup} && sudo systemctl start ${SERVICE}"
      die "обновление не удалось, и базу вернуть не получилось: служба остановлена (см. выше)."
    fi
  fi
  systemctl start "$SERVICE"
  if local_ok; then
    die "обновление не удалось, работает прежняя версия ${old_version}. Журнал: journalctl -u ${SERVICE} -n 100"
  fi
  die "обновление не удалось, и прежняя версия тоже не отвечает. Журнал: journalctl -u ${SERVICE} -n 100"
}

swap_programs() {
  mv "$BIN" "${BIN}.rolled-back"
  mv "$PREV" "$BIN"
  mv "${BIN}.rolled-back" "$PREV"
}

# rollback_restore SNAPSHOT: the snapshot back, then the programs swapped.
# The restore must keep every revocation made after the snapshot (removed
# members, disabled accounts, changed passwords: H3), and an older
# program's restore may not: the program rolled back from restores with
# --keep-schema (the older one then opens the snapshot as it is), or the
# older one when it knows that flag too (then it carries them). Neither:
# 2, nothing changed (R2-1).
rollback_restore() {
  local backup="$1"
  if program_has "$BIN" keep-schema restore -h; then
    restore_data "$backup" --keep-schema || return 1
    swap_programs
  elif program_has "$PREV" keep-schema restore -h; then
    swap_programs
    restore_data "$backup" || {
      swap_programs
      return 1
    }
  else
    return 2
  fi
}

cmd_rollback() {
  local mode=auto
  while (($# > 0)); do
    case "$1" in
      --keep-data) mode=keep ;;
      --restore-data) mode=restore ;;
      *) die "неизвестный параметр $1 (см. --help)" ;;
    esac
    shift
  done
  need_root
  [[ -x "$PREV" ]] || die "нет прежней версии (${PREV}): откатываться не к чему."
  cmp -s "$BIN" "$PREV" && die "прежняя версия совпадает с текущей: откатываться не к чему."
  local current prev backup
  current="$("$BIN" version)"
  prev="$("$PREV" version)"
  backup="$(state_get pre_update_backup)"
  if [[ "$mode" == restore && ! -f "$backup" ]]; then
    die "--restore-data: бэкапа перед обновлением нет${backup:+ (${backup})}."
  fi
  step "Откат ${current} → ${prev}"
  systemctl stop "$SERVICE"
  local restore=0 rc=0
  case "$mode" in
    keep)
      info "База остаётся текущей (--keep-data). Если её схема новее, ${prev} не запустится."
      ;;
    restore)
      info "Возвращаю базу из ${backup} (--restore-data): записанное после этого снимка уйдёт из живой базы."
      restore=1
      ;;
    auto)
      # Keep the data whenever the older program can open it (M8).
      if as_program "$PREV" migrate >/dev/null 2>&1; then
        info "База совместима с ${prev} — остаётся текущей (вернуть снимок: --restore-data)."
      elif [[ -n "$backup" && -f "$backup" ]]; then
        info "База несовместима с ${prev} — возвращаю снимок перед обновлением ${backup}: записанное после него уйдёт из живой базы."
        restore=1
      else
        start_again
        die "база несовместима с ${prev}, а снимка перед обновлением нет — оставляю ${current}."
      fi
      ;;
  esac
  if ((restore)); then
    rollback_restore "$backup" || rc=$?
    if ((rc != 0)); then
      start_again
      if ((rc == 2)); then
        die "откат со снимком отменён: ни ${current}, ни ${prev} не умеют вернуть снимок, сохранив отзывы доступа после него (удаления участников, отключения учёток, смены паролей) — отозванный доступ вернулся бы. Работает ${current}, ничего не изменено. Обновитесь на версию с clowder-server restore --keep-schema и откатывайтесь с неё, или --keep-data, если ${prev} откроет текущую базу."
      fi
      die "откат не завершён: базу вернуть не удалось (см. выше), работает ${current}."
    fi
    state_set pre_update_backup ""
  else
    swap_programs
  fi
  systemctl start "$SERVICE"
  local_ok || die "после отката служба не отвечает: journalctl -u ${SERVICE} -n 100"
  state_set version "$prev"
  state_set prev_version "$current"
  if [[ -f "$S3_ENV" ]] && ! program_has "$BIN" -no-s3 backup -h; then
    warn "${prev} не умеет выгружать в S3: пока не обновитесь, ночные снимки остаются только на этом сервере."
  fi
  info "Готово: работает ${prev}. Вернуть ${current}: sudo bash install.sh rollback"
}

# s3: settings for uploading backups to S3/B2 (docs/clowder/server-design.md 8.3).
# The key id and the secret are read from the terminal (or stdin), never from
# the command line; the file is 0640 root:clowder-s3 and read only by
# "backup" (and s3-check, status, doctor).
cmd_s3() {
  local endpoint="" bucket="" prefix="clowder" region="" keep=0 off=0
  while (($# > 0)); do
    case "$1" in
      --endpoint) endpoint="${2:-}"; shift ;;
      --bucket) bucket="${2:-}"; shift ;;
      --prefix) prefix="${2:-}"; shift ;;
      --region) region="${2:-}"; shift ;;
      --keep) keep="${2:-}"; shift ;;
      --off) off=1 ;;
      *) die "неизвестный параметр $1 (см. --help)" ;;
    esac
    shift
  done
  need_root
  [[ -x "$BIN" ]] || die "Clowder server не установлен: install.sh install."
  # The units and the wrapper of this script before the key goes in: units
  # of 0.2.2–0.2.4 name the key file next to server.env, and the nightly
  # backup would never find the key in its folder, while serve (started
  # with the old units) would not have the folder hidden (R2-9).
  { make_s3_dir && write_wrapper && write_units >/dev/null; } || die "не удалось записать папку ключа, обёртку и службы (место? df -h)."
  systemctl try-restart "$SERVICE" || warn "не удалось перезапустить ${SERVICE}: sudo systemctl restart ${SERVICE}"
  if ((off)); then
    rm -f "$S3_ENV"
    info "Выгрузка в S3 выключена (${S3_ENV} удалён). Снимки в бакете остались."
    return 0
  fi
  program_has "$BIN" s3-check help || die "программа $("$BIN" version) не умеет выгружать в S3: сначала install.sh update."
  [[ -n "$endpoint" && -n "$bucket" ]] || die "нужны --endpoint https://s3.<регион>.backblazeb2.com и --bucket ИМЯ."
  local v
  for v in "$endpoint" "$bucket" "$prefix" "$region" "$keep"; do
    [[ "$v" =~ ^[A-Za-z0-9:/._~+-]*$ ]] || die "недопустимые символы в «${v}»."
  done
  [[ "$keep" =~ ^[0-9]+$ ]] || die "--keep: число (0 — ничего в бакете не удалять)."
  local key_id secret
  if [[ -t 0 ]]; then
    read -r -p "Key ID (keyID ключа приложения B2 / Access Key ID): " key_id
    read -r -s -p "Секретный ключ (не отображается): " secret
    echo
  else
    IFS= read -r key_id || true
    IFS= read -r secret || true
  fi
  [[ -n "$key_id" && -n "$secret" ]] || die "нужны Key ID и секретный ключ."
  [[ "$key_id$secret" =~ ^[A-Za-z0-9/+=._-]+$ ]] || die "в ключе недопустимые символы."
  {
    echo "# Выгрузка бэкапов clowder-server в S3/B2 (install.sh s3). Секрет: файл 0640 root:${S3_GROUP}."
    echo "CLOWDER_S3_ENDPOINT=${endpoint}"
    echo "CLOWDER_S3_BUCKET=${bucket}"
    echo "CLOWDER_S3_PREFIX=${prefix}"
    [[ -n "$region" ]] && echo "CLOWDER_S3_REGION=${region}"
    echo "CLOWDER_S3_KEEP=${keep}"
    echo "CLOWDER_S3_ACCESS_KEY_ID=${key_id}"
    echo "CLOWDER_S3_SECRET_ACCESS_KEY=${secret}"
  } | (umask 077 && cat >"${S3_ENV}.new")
  chown root:"$S3_GROUP" "${S3_ENV}.new"
  chmod 0640 "${S3_ENV}.new"
  # Try first, with a small object (no snapshot, the upload status of the
  # settings in use untouched): settings that do not work never replace them.
  info "Проверяю доступ к бакету…"
  S3_CONFIG_TRY="${S3_ENV}.new"
  if ! as_service s3-check; then
    rm -f "${S3_ENV}.new"
    die "проверка не прошла (см. выше): новые настройки не сохранены, прежние (если были) действуют. Исправьте ключ или бакет и запустите install.sh s3 ещё раз."
  fi
  S3_CONFIG_TRY=""
  mv -f "${S3_ENV}.new" "$S3_ENV"
  info "Настройки в ${S3_ENV}. Первый снимок — сейчас:"
  if ! as_service backup --s3 >/dev/null; then
    warn "первая выгрузка не удалась (см. выше), хотя доступ проверен; настройки оставлены. clowder-server doctor покажет итог ночной выгрузки."
    return 1
  fi
  info "Готово: ночной бэкап (03:30) будет уходить и в ${bucket}/${prefix%/}/."
  if [[ "$keep" == 0 ]]; then
    info "Старые снимки в бакете сервер не удаляет: задайте правило жизненного цикла бакета (см. server/README.md)."
  fi
}

# doctor: clowder-server doctor, plus what only root sees — the ufw rules
# (doctor asks from this machine, which never passes the firewall).
cmd_doctor() {
  need_root
  local as_json=0 arg ufw_status="" st missing="" rc=0
  for arg in "$@"; do
    [[ "$arg" == "--json" || "$arg" == "-json" ]] && as_json=1
  done
  if command -v ufw >/dev/null; then
    st="$(ufw status 2>/dev/null || true)"
    if grep -q '^Status: active' <<<"$st"; then
      grep -qiE '^(80(/tcp)?|http(/tcp)?)[[:space:]]+ALLOW' <<<"$st" || missing+=" 80/tcp"
      grep -qiE '^(443(/tcp)?|https(/tcp)?)[[:space:]]+ALLOW' <<<"$st" || missing+=" 443/tcp"
      if [[ -n "$missing" ]]; then
        ufw_status="missing:${missing# }"
      else
        ufw_status="ok"
      fi
    fi
  fi
  if ((as_json)); then
    local listen="$LISTEN" domain url
    domain="$(state_get domain)"
    url="$(state_get url)"
    if [[ -r "$ENV_FILE" ]]; then
      local env_listen
      env_listen="$(sed -n 's/^CLOWDER_LISTEN=//p' "$ENV_FILE" | tail -1)"
      [[ -n "$env_listen" ]] && listen="$env_listen"
    fi
    if [[ ! -x "$BIN" ]]; then
      printf '{"installed":false,"version":"","domain":%s,"url":%s,"listen":%s,"healthy":false,"setupCodeReady":false,"summary":{"ok":0,"warn":0,"fail":1,"skip":0},"checks":[{"check":"программа","level":"fail","message":"Clowder server не установлен"}]}\n' \
        "$(json_str "$domain")" "$(json_str "$url")" "$(json_str "$listen")"
      return 1
    fi
    local extra=()
    if [[ -n "$ufw_status" ]] && program_has "$BIN" "-ufw" doctor -h; then
      extra+=(--ufw "$ufw_status")
    fi
    if [[ -x "$WRAPPER" ]]; then
      "$WRAPPER" doctor "$@" ${extra[@]+"${extra[@]}"} || rc=$?
    else
      as_service doctor "$@" ${extra[@]+"${extra[@]}"} || rc=$?
    fi
    return "$rc"
  fi
  if [[ -x "$WRAPPER" ]]; then
    "$WRAPPER" doctor "$@" || rc=$?
  else
    as_service doctor "$@" || rc=$?
  fi
  if [[ "$ufw_status" == missing:* ]]; then
    warn "ufw не пускает ${ufw_status#missing:}: ufw allow 80/tcp; ufw allow 443/tcp"
    rc=1
  elif [[ "$ufw_status" == ok ]]; then
    info "  ufw: 80/tcp и 443/tcp открыты"
  fi
  info "  Снаружи порты отсюда не проверить: с другого компьютера — curl -I http://$(state_get domain)/"
  return "$rc"
}

cmd_status() {
  local as_json=0
  while (($# > 0)); do
    case "$1" in
      --json) as_json=1 ;;
      *) die "неизвестный параметр $1 (см. --help)" ;;
    esac
    shift
  done
  need_root
  local domain listen="$LISTEN" env_listen
  domain="$(state_get domain)"
  if [[ -r "$ENV_FILE" ]]; then
    env_listen="$(sed -n 's/^CLOWDER_LISTEN=//p' "$ENV_FILE" | tail -1)"
    [[ -n "$env_listen" ]] && listen="$env_listen"
  fi
  if ((as_json)); then
    local url incomplete ver=""
    local installed=false install_incomplete=false svc_active=false caddy_active=false
    local local_healthy=false https_healthy=false healthy=false setup_code_ready=false
    url="$(state_get url)"
    incomplete="$(state_get install_incomplete)"
    [[ "$incomplete" == 1 ]] && install_incomplete=true
    if [[ -x "$BIN" ]]; then
      ver="$("$BIN" version 2>/dev/null || true)"
      [[ "$incomplete" != 1 ]] && installed=true
      [[ "$(systemctl is-active "$SERVICE" 2>/dev/null || true)" == active ]] && svc_active=true
      [[ "$(systemctl is-active caddy 2>/dev/null || true)" == active ]] && caddy_active=true
      if curl -fsS --connect-timeout 2 --max-time 3 "http://${listen}/v1/info" >/dev/null 2>&1; then
        local_healthy=true
      fi
      if [[ -n "$domain" ]] && curl -fsS --connect-timeout 2 --max-time 3 "https://${domain}/v1/info" >/dev/null 2>&1; then
        https_healthy=true
      fi
      if [[ "$installed" == true && "$local_healthy" == true && "$svc_active" == true ]]; then
        healthy=true
        [[ -f "${DATA}/clowder.db" ]] && setup_code_ready=true
      fi
    fi
    printf '{"installed":%s,"installIncomplete":%s,"version":%s,"domain":%s,"url":%s,"listen":%s,"healthy":%s,"localHealthy":%s,"httpsHealthy":%s,"serviceActive":%s,"caddyActive":%s,"setupCodeReady":%s}\n' \
      "$installed" "$install_incomplete" "$(json_str "$ver")" "$(json_str "$domain")" "$(json_str "$url")" "$(json_str "$listen")" \
      "$healthy" "$local_healthy" "$https_healthy" "$svc_active" "$caddy_active" "$setup_code_ready"
    return 0
  fi
  printf 'служба:        %s\n' "$(systemctl is-active "$SERVICE" 2>/dev/null || true)"
  printf 'бэкап-таймер:  %s, следующий: %s\n' "$(systemctl is-active clowder-backup.timer 2>/dev/null || true)" \
    "$(systemctl show clowder-backup.timer -p NextElapseUSecRealtime --value 2>/dev/null || true)"
  printf 'caddy:         %s, %s\n' "$(systemctl is-active caddy 2>/dev/null || true)" \
    "$(caddy version 2>/dev/null | awk '{print $1}' || true)"
  printf 'автообновления: %s, следующие: %s\n' "$(systemctl is-active apt-daily-upgrade.timer 2>/dev/null || true)" \
    "$(systemctl show apt-daily-upgrade.timer -p NextElapseUSecRealtime --value 2>/dev/null || true)"
  if [[ -x "$PREV" ]]; then
    printf 'прежняя:       %s (для отката)\n' "$("$PREV" version)"
  fi
  printf 'локально:      %s\n' "$(curl -fsS --max-time 5 "http://${listen}/v1/info" 2>/dev/null || echo 'не отвечает')"
  if [[ -n "$domain" ]]; then
    printf 'https:         %s\n' "$(curl -fsS --max-time 10 "https://${domain}/v1/info" 2>/dev/null || echo 'не отвечает')"
    printf 'сертификат:    %s\n' "$(echo | openssl s_client -servername "$domain" -connect "${domain}:443" 2>/dev/null |
      openssl x509 -noout -issuer -enddate 2>/dev/null | tr '\n' ' ' || echo 'нет')"
  fi
  echo
  "$WRAPPER" status
}

cmd_uninstall() {
  local purge=0
  while (($# > 0)); do
    case "$1" in
      --purge) purge=1 ;;
      *) die "неизвестный параметр $1 (см. --help)" ;;
    esac
    shift
  done
  need_root
  step "Удаление Clowder server"
  systemctl disable --now "$SERVICE" clowder-backup.timer >/dev/null 2>&1 || true
  rm -f "${UNIT_DIR}/${SERVICE}.service" "${UNIT_DIR}/clowder-backup.service" "${UNIT_DIR}/clowder-backup.timer"
  systemctl daemon-reload
  rm -f "$WRAPPER"
  rm -rf "$PREFIX"
  if [[ -f "$CADDY_SITE" ]]; then
    # Only the two lines install.sh added go; the rest is someone else's.
    if [[ -f "$CADDYFILE" ]]; then
      { grep -vxF -e "$CADDY_IMPORT_MARK" -e "$CADDY_IMPORT_LINE" "$CADDYFILE" || true; } >"${CADDYFILE}.new"
      chmod 0644 "${CADDYFILE}.new"
      mv -f "${CADDYFILE}.new" "$CADDYFILE"
    fi
    rm -f "$CADDY_SITE"
    systemctl reload caddy 2>/dev/null || true
  elif [[ -f "${CADDYFILE}.orig-clowder" ]]; then
    mv "${CADDYFILE}.orig-clowder" "$CADDYFILE"
    systemctl reload caddy 2>/dev/null || true
  fi
  rm -f "${APT_CONF}/51clowder-unattended"
  if ((purge)); then
    rm -rf "$DATA" "$ETC"
    userdel "$SVC_USER" 2>/dev/null || true
    info "Удалено всё, включая базу и бэкапы."
  else
    info "Программа удалена. База и бэкапы остались в ${DATA}, настройки (и ключ S3, если был) — в ${ETC} (удалить: uninstall --purge)."
  fi
  info "Caddy остался установленным (apt remove caddy, если не нужен)."
}

main() {
  local cmd="${1:-}"
  [[ $# -gt 0 ]] && shift
  case "$cmd" in
    install) cmd_install "$@" ;;
    update) cmd_update "$@" ;;
    rollback) cmd_rollback "$@" ;;
    s3) cmd_s3 "$@" ;;
    status) cmd_status "$@" ;;
    doctor) cmd_doctor "$@" ;;
    uninstall) cmd_uninstall "$@" ;;
    -h | --help | help | "") usage ;;
    *) die "неизвестная команда ${cmd} (см. --help)" ;;
  esac
}

main "$@"
