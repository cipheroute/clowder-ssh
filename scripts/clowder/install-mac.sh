#!/usr/bin/env bash
# Fork (Clowder team sync): установка сборки форка Netcatty на Mac (Apple Silicon)
# вместо текущего /Applications/Netcatty.app.
#
# Использование:
#   bash scripts/clowder/install-mac.sh <файл .dmg | файл .zip | папка>
#
# Подходит то, что скачано с GitHub: .dmg или .zip из Release, zip-архив
# артефакта Actions (внутри .dmg и .zip) или папка, куда браузер его распаковал.
#
# Что делает (повторный запуск безопасен):
#   1. Не работает, пока Netcatty запущен.
#   2. Проверяет, что macOS разрешает Терминалу менять приложение
#      («Управление приложениями» / App Management), до того как что-то менять.
#   3. Сохраняет текущее приложение архивом
#      ~/Library/Application Support/Netcatty-backups/Netcatty-<версия>-<время>.app.zip
#      (ditto сохраняет подпись). Архив нельзя запустить по ошибке, и macOS
#      не считает его вторым Netcatty (Spotlight, ссылки ssh://).
#   4. Копирует папку данных заменяемого приложения целиком в
#      ~/Library/Application Support/Netcatty-backups/data-<время>/: у Clowder
#      (1.0.0 и новее) это ~/Library/Application Support/Clowder, у Netcatty —
#      …/netcatty. Оригинал только читается.
#   5. Ставит новое приложение: сначала рядом, затем меняет местами
#      переименованием. Если замена не удалась, прежнее приложение
#      возвращается на место. Снимает карантин, проверяет подпись.
#   6. Печатает старую и новую версию и как откатиться (rollback-mac.sh).
# Если ровно эта сборка уже установлена, ничего не меняет.
#
# Для проверки скрипта пути можно переопределить переменными окружения:
# CLOWDER_APP_PATH, CLOWDER_BACKUP_DIR, CLOWDER_DATA_DIR, CLOWDER_PLISTBUDDY.
set -euo pipefail

APP_NAME="Clowder"
APP_ID="com.netcatty.app"
APP_PATH="${CLOWDER_APP_PATH:-/Applications/${APP_NAME}.app}"
# Clowder: до переименования форк стоял как Netcatty.app (тот же CFBundleIdentifier).
# Если Clowder.app ещё нет, заменяется он (с копией), а потом переименовывается в Clowder.app.
LEGACY_APP_PATH="${CLOWDER_LEGACY_APP_PATH:-/Applications/Netcatty.app}"
RENAME_TO=""
# Не внутри папки данных приложения (…/netcatty) и не в папке Applications.
BACKUP_DIR="${CLOWDER_BACKUP_DIR:-${HOME}/Library/Application Support/Netcatty-backups}"
# Здесь первые версии скрипта хранили копии в виде запускаемых .app.
LEGACY_BACKUP_DIR="${HOME}/Applications/Netcatty-backups"
SUPPORT_DIR="${HOME}/Library/Application Support"
# Пусто — папка данных заменяемого приложения (data_dir_of_app, ниже).
DATA_DIR="${CLOWDER_DATA_DIR:-}"
PLISTBUDDY="${CLOWDER_PLISTBUDDY:-/usr/libexec/PlistBuddy}"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

info() { printf '%s\n' "$*"; }
warn() { printf 'Внимание: %s\n' "$*" >&2; }
die() {
  printf 'Ошибка: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<EOF
Установка сборки форка Netcatty вместо ${APP_PATH}.

  bash ${BASH_SOURCE[0]} <файл .dmg | файл .zip | папка с ними>

Перед заменой сохраняет копии приложения (архивом .app.zip) и данных в
${BACKUP_DIR}.
Откат: bash ${SCRIPT_DIR}/rollback-mac.sh
EOF
}

plist_value() {
  "$PLISTBUDDY" -c "Print :$2" "$1/Contents/Info.plist" 2>/dev/null || true
}

# Clowder: папка данных — по имени приложения (productName): Clowder (1.0.0 и
# новее) живёт в …/Clowder, Netcatty и сборки форка до переименования — в
# …/netcatty. Clowder при первом запуске копирует …/netcatty к себе и больше её
# не меняет, поэтому перед заменой Clowder копировать надо …/Clowder.
data_dir_of_app() {
  if [[ -d "$1" ]]; then
    if [[ "$(plist_value "$1" CFBundleExecutable)" == "Clowder" ]]; then
      printf '%s' "${SUPPORT_DIR}/Clowder"
    else
      printf '%s' "${SUPPORT_DIR}/netcatty"
    fi
  elif [[ -d "${SUPPORT_DIR}/Clowder" ]]; then
    printf '%s' "${SUPPORT_DIR}/Clowder"
  else
    printf '%s' "${SUPPORT_DIR}/netcatty"
  fi
}

safe_name() {
  printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'
}

lowercase() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

first_line() {
  printf '%s' "${1%%$'\n'*}"
}

cdhash_of() {
  local out
  out="$(codesign -dvvv "$1" 2>&1)" || return 0
  printf '%s\n' "$out" | sed -n 's/^CDHash=//p'
}

die_app_management() {
  cat >&2 <<EOF
Ошибка: macOS не даёт этому Терминалу менять ${APP_PATH}.
Так работает защита «Управление приложениями» (App Management) в macOS 13 и новее.
  1. «Системные настройки» → «Конфиденциальность и безопасность» →
     «Управление приложениями» (App Management).
  2. Включите там приложение, в котором запускаете скрипт (Терминал, iTerm…).
  3. Полностью закройте его (⌘Q), откройте снова и запустите скрипт ещё раз.
Ничего не изменено: приложение и данные не тронуты.
EOF
  exit 1
}

WORK=""
STAGED=""
OLD_APP=""
INSTALLED=0
PROBE=""
MOUNTS=()
MOUNT_COUNT=0
APP_BACKUP=""
DATA_BACKUP=""

cleanup() {
  # Код, с которым завершается скрипт: ловушка EXIT не должна его подменять
  # (bash 3.2 на macOS берёт код последней команды ловушки).
  local rc=$?
  local mount
  if [[ -n "$PROBE" ]]; then
    rm -f "$PROBE" 2>/dev/null || true
  fi
  # Прервали между двумя переименованиями: вернуть прежнее приложение.
  if [[ -n "$OLD_APP" && -e "$OLD_APP" ]]; then
    if (( INSTALLED )); then
      rm -rf "$OLD_APP" 2>/dev/null || warn "удалите вручную «${OLD_APP}»"
    elif [[ ! -e "$APP_PATH" ]] && mv "$OLD_APP" "$APP_PATH"; then
      warn "прежнее приложение возвращено на место: ${APP_PATH}"
    else
      warn "прежнее приложение осталось в «${OLD_APP}». Верните его: mv \"${OLD_APP}\" \"${APP_PATH}\""
    fi
  fi
  for mount in ${MOUNTS[@]+"${MOUNTS[@]}"}; do
    hdiutil detach -quiet "$mount" >/dev/null 2>&1 \
      || hdiutil detach -force -quiet "$mount" >/dev/null 2>&1 \
      || warn "не удалось отключить образ ${mount}; отключите его в Finder"
  done
  if [[ -n "$STAGED" && -e "$STAGED" ]]; then
    rm -rf "$STAGED"
  fi
  if [[ -n "$WORK" && -d "$WORK" ]]; then
    rm -rf "$WORK"
  fi
  return "$rc"
}

on_error() {
  printf 'Ошибка: установка прервана (строка %s).\n' "$1" >&2
  if [[ -n "$APP_BACKUP" ]]; then
    printf 'Копия прежнего приложения: %s\n' "$APP_BACKUP" >&2
    printf 'Вернуть её: bash "%s/rollback-mac.sh"\n' "$SCRIPT_DIR" >&2
  fi
  if [[ -n "$DATA_BACKUP" ]]; then
    printf 'Копия данных: %s\n' "$DATA_BACKUP" >&2
  fi
}

trap cleanup EXIT
trap 'on_error $LINENO' ERR

find_app() {
  # Clowder.app (или Netcatty.app — сборки до переименования) не глубже двух
  # уровней. find не идёт по ссылкам, поэтому ссылка «Applications» внутри .dmg
  # не приведёт к установленному приложению.
  local found
  found="$(find "$1" -maxdepth 2 -type d \( -name "${APP_NAME}.app" -o -name "Netcatty.app" \) -prune -print 2>/dev/null | LC_ALL=C sort)"
  first_line "$found"
}

pick_package() {
  # Сначала .dmg, потом .zip; файлы для macOS arm64 приоритетнее.
  local pattern found
  for pattern in '*mac-arm64*.dmg' '*.dmg' '*mac-arm64*.zip' '*.zip'; do
    found="$(find "$1" -maxdepth 2 -type f -name "$pattern" 2>/dev/null | LC_ALL=C sort)"
    if [[ -n "$found" ]]; then
      first_line "$found"
      return 0
    fi
  done
  return 1
}

SOURCE_APP=""

resolve_source() {
  local src="$1" depth="$2" app pkg dir
  if (( depth > 3 )); then
    die "не нашёл ${APP_NAME}.app в «$1»"
  fi
  if [[ -d "$src" && "$src" == *.app ]]; then
    SOURCE_APP="$src"
    return 0
  fi
  if [[ -d "$src" ]]; then
    app="$(find_app "$src")"
    if [[ -n "$app" ]]; then
      SOURCE_APP="$app"
      return 0
    fi
    pkg="$(pick_package "$src")" || die "в «${src}» нет ни ${APP_NAME}.app, ни .dmg, ни .zip"
    resolve_source "$pkg" $((depth + 1))
    return 0
  fi
  [[ -f "$src" ]] || die "файл «${src}» не найден"
  case "$src" in
    *.dmg | *.DMG)
      MOUNT_COUNT=$((MOUNT_COUNT + 1))
      dir="$WORK/mount-$MOUNT_COUNT"
      mkdir -p "$dir"
      info "Подключаю образ только для чтения: $src"
      hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$dir" "$src" >/dev/null \
        || die "не удалось подключить образ «${src}»"
      MOUNTS+=("$dir")
      resolve_source "$dir" $((depth + 1))
      ;;
    *.zip | *.ZIP)
      MOUNT_COUNT=$((MOUNT_COUNT + 1))
      dir="$WORK/unzip-$MOUNT_COUNT"
      mkdir -p "$dir"
      info "Распаковываю: $src"
      ditto -x -k "$src" "$dir" || die "не удалось распаковать «${src}»"
      resolve_source "$dir" $((depth + 1))
      ;;
    *)
      die "не понимаю «${src}»: нужен .dmg, .zip или папка"
      ;;
  esac
}

# Архив копии читается и в нём то же приложение той же версии.
verify_app_archive() {
  local archive="$1" expected_version="$2" check app version
  check="$WORK/backup-check"
  rm -rf "$check"
  mkdir -p "$check"
  ditto -x -k "$archive" "$check" || return 1
  app="$(find "$check" -mindepth 1 -maxdepth 1 -type d -name '*.app' -print 2>/dev/null | LC_ALL=C sort)"
  app="$(first_line "$app")"
  [[ -n "$app" ]] || return 1
  [[ "$(plist_value "$app" CFBundleIdentifier)" == "$APP_ID" ]] || return 1
  version="$(plist_value "$app" CFBundleShortVersionString)"
  [[ "${version:-unknown}" == "$expected_version" ]] || return 1
  rm -rf "$check"
}

# --- проверки ---------------------------------------------------------------

if [[ $# -eq 1 && ( "$1" == "-h" || "$1" == "--help" ) ]]; then
  usage
  exit 0
fi
if [[ $# -ne 1 ]]; then
  usage >&2
  exit 2
fi

[[ "$(uname -s)" == "Darwin" ]] || die "скрипт только для macOS."
[[ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" == "1" ]] \
  || die "сборка форка только для Mac на Apple Silicon (M1 и новее)."
[[ -x "$PLISTBUDDY" ]] || die "не найден $PLISTBUDDY"

backup_dir_lc="$(lowercase "${BACKUP_DIR%/}")/"
case "$backup_dir_lc" in
  */applications/*) die "папка копий «${BACKUP_DIR}» не должна быть в папке Applications." ;;
esac

if pgrep -x "$APP_NAME" >/dev/null 2>&1 || pgrep -x "Netcatty" >/dev/null 2>&1; then
  die "Clowder или Netcatty запущен. Закройте его (⌘Q; в трее — «Выйти») и запустите скрипт снова."
fi
for caskroom in /opt/homebrew/Caskroom/netcatty /usr/local/Caskroom/netcatty; do
  if [[ -d "$caskroom" ]]; then
    warn "Netcatty ставился через Homebrew (${caskroom}). После установки форка не запускайте"
    warn "«brew upgrade --cask netcatty» и «brew upgrade --greedy» — они вернут оригинал;"
    warn "никогда не делайте «brew uninstall --zap netcatty» — это удалит данные."
  fi
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/netcatty-install.XXXXXX")"
resolve_source "$1" 0

if [[ -e "$APP_PATH" && "$SOURCE_APP" -ef "$APP_PATH" ]]; then
  die "«${SOURCE_APP}» — это и есть установленное приложение. Укажите скачанный .dmg или .zip."
fi

new_id="$(plist_value "$SOURCE_APP" CFBundleIdentifier)"
[[ "$new_id" == "$APP_ID" ]] || die "«${SOURCE_APP}» — не Clowder/Netcatty (CFBundleIdentifier=${new_id:-нет})."
new_version="$(plist_value "$SOURCE_APP" CFBundleShortVersionString)"
new_exe="$SOURCE_APP/Contents/MacOS/$(plist_value "$SOURCE_APP" CFBundleExecutable)"
[[ -f "$new_exe" && -x "$new_exe" ]] || die "в «${SOURCE_APP}» нет исполняемого файла — архив повреждён?"
new_archs="$(lipo -archs "$new_exe" 2>/dev/null || true)"
[[ " $new_archs " == *" arm64 "* ]] || die "это сборка не для Apple Silicon (архитектуры: ${new_archs:-?})."
info "Новая сборка: ${APP_NAME} ${new_version:-?} ($SOURCE_APP)"

if [[ ! -d "$APP_PATH" && -d "$LEGACY_APP_PATH" ]]   && [[ "$(plist_value "$LEGACY_APP_PATH" CFBundleIdentifier)" == "$APP_ID" ]]; then
  info "Найден прежний ${LEGACY_APP_PATH}: заменю его и переименую в ${APP_PATH}."
  RENAME_TO="$APP_PATH"
  APP_PATH="$LEGACY_APP_PATH"
fi

if [[ -z "$DATA_DIR" ]]; then
  DATA_DIR="$(data_dir_of_app "$APP_PATH")"
fi
data_dir_lc="$(lowercase "${DATA_DIR%/}")/"
case "$backup_dir_lc" in
  "$data_dir_lc"*) die "папка копий «${BACKUP_DIR}» не должна быть внутри папки данных «${DATA_DIR}»." ;;
esac
case "$data_dir_lc" in
  "$backup_dir_lc"*) die "папка данных «${DATA_DIR}» не должна быть внутри папки копий «${BACKUP_DIR}»." ;;
esac

old_version=""
if [[ -d "$APP_PATH" ]]; then
  old_version="$(plist_value "$APP_PATH" CFBundleShortVersionString)"
  old_version="${old_version:-unknown}"
  info "Установлено сейчас: ${APP_NAME} ${old_version}"
  new_hash="$(cdhash_of "$SOURCE_APP")"
  if [[ -n "$new_hash" && "$new_hash" == "$(cdhash_of "$APP_PATH")" ]]; then
    xattr -dr com.apple.quarantine "$APP_PATH" 2>/dev/null || true
    info "Эта же сборка уже установлена (${old_version}). Ничего не меняю."
    exit 0
  fi
fi

parent="$(dirname "$APP_PATH")"
[[ -w "$parent" ]] || die "нет прав на запись в «${parent}». Войдите под учётной записью администратора."
# Оригинал подписан другим разработчиком: в macOS 13+ менять его можно, только
# если Терминалу разрешено «Управление приложениями». Проверяем до копий.
if [[ -d "$APP_PATH" ]]; then
  [[ -w "$APP_PATH" && -w "$APP_PATH/Contents" ]] \
    || die "нет прав на изменение «${APP_PATH}» (владелец — другой пользователь). Войдите под учётной записью, которая ставила Netcatty, или под администратором."
  PROBE="$APP_PATH/Contents/.clowder-write-probe-$$"
  if ! touch "$PROBE" 2>/dev/null; then
    PROBE=""
    die_app_management
  fi
  rm -f "$PROBE"
  PROBE=""
fi

# --- копии ------------------------------------------------------------------

ts="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"

if [[ -d "$APP_PATH" ]]; then
  APP_BACKUP="$BACKUP_DIR/$(basename "$APP_PATH" .app)-$(safe_name "$old_version")-${ts}.app.zip"
  if [[ -e "$APP_BACKUP" ]]; then
    APP_BACKUP="${APP_BACKUP%.app.zip}-$$.app.zip"
  fi
  info "Сохраняю текущее приложение архивом → $APP_BACKUP"
  ditto -c -k --sequesterRsrc --keepParent "$APP_PATH" "$APP_BACKUP"
  verify_app_archive "$APP_BACKUP" "$old_version" \
    || die "архив копии приложения не читается ($APP_BACKUP); приложение не тронуто."
  info "  версия в копии: ${old_version}, размер архива: $(du -sh "$APP_BACKUP" | cut -f1)"
else
  warn "${APP_PATH} не найден — ставлю без копии приложения."
fi

if [[ -d "$DATA_DIR" ]]; then
  DATA_BACKUP="$BACKUP_DIR/data-${ts}"
  if [[ -e "$DATA_BACKUP" ]]; then
    DATA_BACKUP="${DATA_BACKUP}-$$"
  fi
  info "Копирую данные (оригинал не меняется): $DATA_DIR → $DATA_BACKUP"
  ditto "$DATA_DIR" "$DATA_BACKUP" || die "не удалось скопировать данные; приложение не тронуто."
  info "  размер копии: $(du -sh "$DATA_BACKUP" | cut -f1)"
else
  warn "папки данных «${DATA_DIR}» нет — копировать нечего."
fi

# --- установка --------------------------------------------------------------

STAGED="$parent/.$(basename "$APP_PATH").installing-$$"
rm -rf "$STAGED"
info "Копирую ${APP_NAME} ${new_version} в $parent"
ditto "$SOURCE_APP" "$STAGED"
xattr -dr com.apple.quarantine "$STAGED" 2>/dev/null || true
# Замена переименованием: прежнее приложение не удаляется, пока новое не
# встало на его место, и возвращается, если замена не удалась.
if [[ -d "$APP_PATH" ]]; then
  OLD_APP="$parent/.$(basename "$APP_PATH").old-$$"
  rm -rf "$OLD_APP"
  if ! mv "$APP_PATH" "$OLD_APP"; then
    OLD_APP=""
    die_app_management
  fi
fi
if ! mv "$STAGED" "$APP_PATH"; then
  if [[ -n "$OLD_APP" && ! -e "$APP_PATH" ]] && mv "$OLD_APP" "$APP_PATH"; then
    OLD_APP=""
    die "не удалось поставить новое приложение; прежнее (${old_version}) возвращено на место."
  fi
  die "не удалось поставить новое приложение. Прежнее: «${OLD_APP:-нет}», копия: «${APP_BACKUP:-нет}»."
fi
STAGED=""
INSTALLED=1
if [[ -n "$OLD_APP" ]]; then
  rm -rf "$OLD_APP" || warn "не удалось удалить «${OLD_APP}»; удалите его вручную."
  OLD_APP=""
fi
xattr -dr com.apple.quarantine "$APP_PATH" 2>/dev/null || true
if xattr -p com.apple.quarantine "$APP_PATH" >/dev/null 2>&1; then
  warn "не снялся карантин. Выполните: xattr -dr com.apple.quarantine \"$APP_PATH\""
fi
if [[ -x "$LSREGISTER" ]]; then
  "$LSREGISTER" -f "$APP_PATH" >/dev/null 2>&1 || true
fi

if verify_output="$(codesign --verify --deep --strict "$APP_PATH" 2>&1)"; then
  signature="$(codesign -dv "$APP_PATH" 2>&1 | sed -n 's/^Signature=//p' || true)"
  info "Подпись проверена (${signature:-Developer ID})."
else
  warn "codesign --verify не прошёл:"
  printf '%s\n' "$verify_output" >&2
  warn "для ad-hoc сборки это бывает некритично. Если приложение не откроется — откатитесь (см. ниже)."
fi

if [[ -n "$RENAME_TO" ]]; then
  if [[ ! -e "$RENAME_TO" ]] && mv "$APP_PATH" "$RENAME_TO"; then
    APP_PATH="$RENAME_TO"
    "$LSREGISTER" -f "$APP_PATH" >/dev/null 2>&1 || true
  else
    warn "не удалось переименовать «${APP_PATH}» в «${RENAME_TO}» — приложение осталось под старым именем."
  fi
fi

installed_version="$(plist_value "$APP_PATH" CFBundleShortVersionString)"

if [[ -d "$LEGACY_BACKUP_DIR" && "$LEGACY_BACKUP_DIR" != "$BACKUP_DIR" ]]; then
  warn "в «${LEGACY_BACKUP_DIR}» лежат копии от прошлой версии скрипта. Это запускаемые"
  warn "приложения: Spotlight и ссылки ssh:// могут открыть их вместо /Applications/Netcatty.app."
  warn "Откатиться из них можно, указав путь: bash \"${SCRIPT_DIR}/rollback-mac.sh\" <копия .app>."
  warn "Когда они не нужны, удалите папку: rm -rf \"${LEGACY_BACKUP_DIR}\""
fi

cat <<EOF

Готово: ${APP_NAME} ${old_version:-(не было)} → ${installed_version:-?}
  Приложение:            ${APP_PATH}
  Копия приложения:      ${APP_BACKUP:-(не делалась)}
  Копия данных:          ${DATA_BACKUP:-(не делалась)}

Первый запуск:
  - Если папки ~/Library/Application Support/Clowder ещё нет, Clowder сам скопирует в неё
    данные из …/netcatty (старая папка остаётся копией): хосты, ключи, настройки синхронизации.
  - Пароли и ключи хостов, мастер-ключи синхронизации Netcatty зашифровал ключом
    «Netcatty Safe Storage» из связки ключей; Clowder прочитает его один раз — macOS спросит
    пароль от входа в Mac: нажмите «Разрешать всегда» (не «Запретить»). Свой ключ у Clowder —
    «Clowder Safe Storage», его macOS тоже спросит один раз.
  - Если спросит доступ к локальной сети — «Разрешить».

Откат на прежнее приложение (данные не трогаются):
  bash "${SCRIPT_DIR}/rollback-mac.sh"
Откат вместе с данными (спросит подтверждение):
  bash "${SCRIPT_DIR}/rollback-mac.sh" --with-data
EOF
