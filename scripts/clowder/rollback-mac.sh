#!/usr/bin/env bash
# Fork (Clowder team sync): откат Clowder (или Netcatty) на Mac к копии, которую
# сохранил install-mac.sh в ~/Library/Application Support/Netcatty-backups.
#
# Использование:
#   bash scripts/clowder/rollback-mac.sh                    # самая свежая копия приложения
#   bash scripts/clowder/rollback-mac.sh <копия .app.zip>   # конкретная копия (или старая .app)
#   bash scripts/clowder/rollback-mac.sh --with-data        # и данные из самой свежей data-<время>
#   bash scripts/clowder/rollback-mac.sh --data <папка>     # и данные из указанной копии
#   bash scripts/clowder/rollback-mac.sh --list             # показать копии
#
# Копии приложения — архивы Clowder-…/Netcatty-….app.zip: их нельзя запустить
# по ошибке. Копия встаёт под своим именем (Clowder.app или Netcatty.app) вместо
# установленного приложения, а оно сохраняется архивом
# (before-rollback-<имя>-<версия>-<время>.app.zip), поэтому откат обратим.
# Данные возвращаются только с --with-data / --data и только после
# подтверждения, в папку данных возвращаемого приложения (Clowder — …/Clowder,
# Netcatty — …/netcatty): текущая переносится в before-rollback-data-<время>,
# на её место копируется выбранная копия. Если не удалось — она возвращается.
# Пути для проверки скрипта: CLOWDER_APP_PATH, CLOWDER_LEGACY_APP_PATH,
# CLOWDER_BACKUP_DIR, CLOWDER_DATA_DIR, CLOWDER_PLISTBUDDY.
set -euo pipefail

APP_NAME="Clowder"
APP_ID="com.netcatty.app"
APP_PATH="${CLOWDER_APP_PATH:-/Applications/${APP_NAME}.app}"
# Оригинал и сборки форка до переименования стоят как Netcatty.app.
LEGACY_APP_PATH="${CLOWDER_LEGACY_APP_PATH:-/Applications/Netcatty.app}"
if [[ ! -d "$APP_PATH" && -d "$LEGACY_APP_PATH" ]]; then
  APP_PATH="$LEGACY_APP_PATH"
fi
BACKUP_DIR="${CLOWDER_BACKUP_DIR:-${HOME}/Library/Application Support/Netcatty-backups}"
# Здесь первые версии install-mac.sh хранили копии в виде запускаемых .app.
LEGACY_BACKUP_DIR="${HOME}/Applications/Netcatty-backups"
SUPPORT_DIR="${HOME}/Library/Application Support"
# Пусто — папка данных возвращаемого приложения (ниже, по его имени).
DATA_DIR="${CLOWDER_DATA_DIR:-}"
PLISTBUDDY="${CLOWDER_PLISTBUDDY:-/usr/libexec/PlistBuddy}"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
# Имя возвращаемого приложения (Clowder или Netcatty) и куда оно встанет.
RESTORED_NAME=""
TARGET_PATH=""

info() { printf '%s\n' "$*"; }
warn() { printf 'Внимание: %s\n' "$*" >&2; }
die() {
  printf 'Ошибка: %s\n' "$*" >&2
  exit 1
}

usage() {
  sed -n '2,21s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"
}

plist_value() {
  "$PLISTBUDDY" -c "Print :$2" "$1/Contents/Info.plist" 2>/dev/null || true
}

safe_name() {
  printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'
}

first_line() {
  printf '%s' "${1%%$'\n'*}"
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

# Самая свежая копия по отметке времени в имени
# (<prefix>…<ГГГГММДД-ЧЧММСС>[-pid]<suffix>) среди всех префиксов; kind: file или dir.
newest_backup() {
  local suffix="$1" kind="$2" best="" best_ts="" prefix path base stamp
  local re='([0-9]{8}-[0-9]{6})(-[0-9]+)?$'
  shift 2
  for prefix in "$@"; do
    for path in "$BACKUP_DIR/$prefix"*"$suffix"; do
      if [[ "$kind" == "file" ]]; then
        [[ -f "$path" ]] || continue
      else
        [[ -d "$path" ]] || continue
      fi
      base="$(basename "$path")"
      base="${base%"$suffix"}"
      if [[ $base =~ $re ]]; then
        stamp="${BASH_REMATCH[1]}${BASH_REMATCH[2]}"
        if [[ -z "$best" || "$stamp" > "$best_ts" ]]; then
          best="$path"
          best_ts="$stamp"
        fi
      fi
    done
  done
  printf '%s' "$best"
}

list_backups() {
  local path found=0
  info "Копии в ${BACKUP_DIR}:"
  for path in "$BACKUP_DIR"/*; do
    [[ -e "$path" ]] || continue
    found=1
    if [[ -f "$path" && "$path" == *.app.zip ]]; then
      info "  $(basename "$path")  (архив приложения, $(du -sh "$path" | cut -f1))"
    elif [[ -d "$path" && "$path" == *.app ]]; then
      info "  $(basename "$path")  (версия $(plist_value "$path" CFBundleShortVersionString))"
    elif [[ -d "$path" ]]; then
      info "  $(basename "$path")/  (данные, $(du -sh "$path" | cut -f1))"
    fi
  done
  (( found )) || info "  (пусто)"
}

WORK=""
STAGED=""
OLD_APP=""
SWAPPED=0
PROBE=""
moved_data=""
data_restored=0

cleanup() {
  # Код, с которым завершается скрипт: ловушка EXIT не должна его подменять
  # (bash 3.2 на macOS берёт код последней команды ловушки).
  local rc=$?
  if [[ -n "$PROBE" ]]; then
    rm -f "$PROBE" 2>/dev/null || true
  fi
  if [[ -n "$OLD_APP" && -e "$OLD_APP" ]]; then
    if (( SWAPPED )); then
      rm -rf "$OLD_APP" 2>/dev/null || warn "удалите вручную «${OLD_APP}»"
    elif [[ ! -e "$APP_PATH" ]] && mv "$OLD_APP" "$APP_PATH"; then
      warn "прежнее приложение возвращено на место: ${APP_PATH}"
    else
      warn "прежнее приложение осталось в «${OLD_APP}». Верните его: mv \"${OLD_APP}\" \"${APP_PATH}\""
    fi
  fi
  if [[ -n "$STAGED" && -e "$STAGED" ]]; then
    rm -rf "$STAGED"
  fi
  if [[ -n "$WORK" && -d "$WORK" ]]; then
    rm -rf "$WORK"
  fi
  return "$rc"
}

on_error() {
  printf 'Ошибка: откат прерван (строка %s). Копии в %s не тронуты.\n' "$1" "$BACKUP_DIR" >&2
  if [[ -n "$moved_data" && "$data_restored" -eq 0 ]]; then
    printf 'Текущие данные перенесены в %s. Не запускайте %s, пока не вернёте их:\n' "$moved_data" "${RESTORED_NAME:-Clowder}" >&2
    printf '  rm -rf "%s" && mv "%s" "%s"\n' "$DATA_DIR" "$moved_data" "$DATA_DIR" >&2
  fi
}

trap cleanup EXIT
trap 'on_error $LINENO' ERR

# Распаковать архив копии во временную папку рядом с приложением; печатает путь к .app.
extract_app_archive() {
  local archive="$1" dest="$2" app
  mkdir -p "$dest"
  ditto -x -k "$archive" "$dest" || return 1
  app="$(find "$dest" -mindepth 1 -maxdepth 1 -type d -name '*.app' -print 2>/dev/null | LC_ALL=C sort)"
  app="$(first_line "$app")"
  [[ -n "$app" ]] || return 1
  printf '%s' "$app"
}

with_data=0
show_list=0
backup_app=""
data_backup=""
while (( $# > 0 )); do
  case "$1" in
    --with-data) with_data=1 ;;
    --data)
      shift
      (( $# > 0 )) || die "после --data нужен путь к папке data-<время>"
      data_backup="$1"
      with_data=1
      ;;
    --list) show_list=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*) die "неизвестный флаг $1 (см. --help)" ;;
    *)
      [[ -z "$backup_app" ]] || die "лишний аргумент «$1»"
      backup_app="$1"
      ;;
  esac
  shift
done

[[ "$(uname -s)" == "Darwin" ]] || die "скрипт только для macOS."
[[ -x "$PLISTBUDDY" ]] || die "не найден $PLISTBUDDY"
if [[ ! -d "$BACKUP_DIR" && -z "$backup_app" ]]; then
  if [[ -d "$LEGACY_BACKUP_DIR" ]]; then
    die "нет папки с копиями ${BACKUP_DIR}. Старые копии лежат в ${LEGACY_BACKUP_DIR}: укажите нужную .app путём."
  fi
  die "нет папки с копиями ${BACKUP_DIR}."
fi

if (( show_list )); then
  [[ -d "$BACKUP_DIR" ]] || die "нет папки с копиями ${BACKUP_DIR}."
  list_backups
  exit 0
fi

if pgrep -x "$APP_NAME" >/dev/null 2>&1 || pgrep -x "Netcatty" >/dev/null 2>&1; then
  die "Clowder или Netcatty запущен. Закройте его (⌘Q; в трее — «Выйти») и запустите скрипт снова."
fi

if [[ -z "$backup_app" ]]; then
  backup_app="$(newest_backup ".app.zip" file "Clowder-" "Netcatty-")"
  [[ -n "$backup_app" ]] || die "в ${BACKUP_DIR} нет копий Clowder-*.app.zip и Netcatty-*.app.zip (см. --list)."
fi
backup_app="${backup_app%/}"
case "$backup_app" in
  *.app.zip) [[ -f "$backup_app" ]] || die "«${backup_app}» — не файл." ;;
  *.app) [[ -d "$backup_app" ]] || die "«${backup_app}» — не папка .app." ;;
  *) die "«${backup_app}» — не копия приложения (нужен .app.zip или .app)." ;;
esac

if (( with_data )); then
  if [[ -z "$data_backup" ]]; then
    data_backup="$(newest_backup "" dir "data-")"
    [[ -n "$data_backup" ]] || die "в ${BACKUP_DIR} нет копий данных data-* (см. --list)."
  fi
  data_backup="${data_backup%/}"
  [[ -d "$data_backup" ]] || die "«${data_backup}» — не папка."
fi

parent="$(dirname "$APP_PATH")"
[[ -w "$parent" ]] || die "нет прав на запись в «${parent}». Войдите под учётной записью администратора."
# Как в install-mac.sh: в macOS 13+ менять приложение другого разработчика
# можно, только если Терминалу разрешено «Управление приложениями».
if [[ -d "$APP_PATH" ]]; then
  [[ -w "$APP_PATH" && -w "$APP_PATH/Contents" ]] \
    || die "нет прав на изменение «${APP_PATH}» (владелец — другой пользователь); ничего не изменено."
  PROBE="$APP_PATH/Contents/.clowder-write-probe-$$"
  if ! touch "$PROBE" 2>/dev/null; then
    PROBE=""
    die_app_management
  fi
  rm -f "$PROBE"
  PROBE=""
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/netcatty-rollback.XXXXXX")"

# Готовим восстанавливаемое приложение рядом с установленным (тот же том,
# поэтому замена — переименование).
STAGED="$parent/.${APP_NAME}.app.restoring-$$"
rm -rf "$STAGED"
if [[ "$backup_app" == *.app.zip ]]; then
  info "Распаковываю копию $backup_app"
  extracted="$(extract_app_archive "$backup_app" "$STAGED")" \
    || die "не удалось распаковать «${backup_app}»; ничего не изменено."
  restore_app="$extracted"
else
  ditto "$backup_app" "$STAGED/${APP_NAME}.app"
  restore_app="$STAGED/${APP_NAME}.app"
fi
[[ "$(plist_value "$restore_app" CFBundleIdentifier)" == "$APP_ID" ]] \
  || die "«${backup_app}» — не Clowder/Netcatty; ничего не изменено."
backup_version="$(plist_value "$restore_app" CFBundleShortVersionString)"
xattr -dr com.apple.quarantine "$restore_app" 2>/dev/null || true

# Копия встаёт под своим именем: Clowder.app (1.0.0 и новее) или Netcatty.app
# (оригинал, сборки форка до переименования), на место установленного.
RESTORED_NAME="$(plist_value "$restore_app" CFBundleExecutable)"
case "$RESTORED_NAME" in
  Clowder | Netcatty) ;;
  *) RESTORED_NAME="$(basename "$APP_PATH" .app)" ;;
esac
TARGET_PATH="$parent/${RESTORED_NAME}.app"
if [[ "$TARGET_PATH" != "$APP_PATH" && -e "$TARGET_PATH" ]]; then
  die "рядом с «${APP_PATH}» уже есть «${TARGET_PATH}». Уберите лишнее приложение и запустите скрипт снова; ничего не изменено."
fi
# Папка данных возвращаемого приложения: Clowder — …/Clowder, Netcatty — …/netcatty.
if [[ -z "$DATA_DIR" ]]; then
  if [[ "$RESTORED_NAME" == "Clowder" ]]; then
    DATA_DIR="${SUPPORT_DIR}/Clowder"
  else
    DATA_DIR="${SUPPORT_DIR}/netcatty"
  fi
fi

current_version=""
if [[ -d "$APP_PATH" ]]; then
  current_version="$(plist_value "$APP_PATH" CFBundleShortVersionString)"
  current_version="${current_version:-unknown}"
fi

info "Откат: $(basename "$APP_PATH" .app) ${current_version:-(не установлен)} → ${RESTORED_NAME} ${backup_version:-?}"
info "  из копии: $backup_app"
if (( with_data )); then
  info "  данные:   $data_backup"
  info "  текущие данные ($DATA_DIR) будут перенесены в ${BACKUP_DIR}/before-rollback-data-<время>."
  info "  Всё, что изменилось после этой копии (новые хосты, ключи, настройки), пропадёт из приложения,"
  info "  но останется в before-rollback-data-<время>."
  answer=""
  read -r -p "Вернуть и данные? Введите «да»: " answer || true
  if [[ "$answer" != "да" && "$answer" != "yes" ]]; then
    die "отменено. Ничего не изменено."
  fi
fi

ts="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"
if [[ -d "$APP_PATH" ]]; then
  current_copy="$BACKUP_DIR/before-rollback-$(basename "$APP_PATH" .app)-$(safe_name "$current_version")-${ts}.app.zip"
  if [[ -e "$current_copy" ]]; then
    current_copy="${current_copy%.app.zip}-$$.app.zip"
  fi
  info "Сохраняю текущее приложение архивом → $current_copy"
  ditto -c -k --sequesterRsrc --keepParent "$APP_PATH" "$current_copy"
  check_app="$(extract_app_archive "$current_copy" "$WORK/check")" \
    || die "архив текущего приложения не читается ($current_copy); ничего не изменено."
  [[ "$(plist_value "$check_app" CFBundleShortVersionString)" == "$current_version" ]] \
    || die "архив текущего приложения не читается ($current_copy); ничего не изменено."
  rm -rf "$WORK/check"
fi

# Замена переименованием: текущее приложение возвращается, если не удалось.
if [[ -d "$APP_PATH" ]]; then
  OLD_APP="$parent/.$(basename "$APP_PATH").old-$$"
  rm -rf "$OLD_APP"
  if ! mv "$APP_PATH" "$OLD_APP"; then
    OLD_APP=""
    die_app_management
  fi
fi
if ! mv "$restore_app" "$TARGET_PATH"; then
  if [[ -n "$OLD_APP" && ! -e "$APP_PATH" ]] && mv "$OLD_APP" "$APP_PATH"; then
    OLD_APP=""
    die "не удалось поставить копию; текущее приложение (${current_version}) возвращено на место."
  fi
  die "не удалось поставить копию. Текущее приложение: «${OLD_APP:-нет}»."
fi
SWAPPED=1
if [[ -n "$OLD_APP" ]]; then
  rm -rf "$OLD_APP" || warn "не удалось удалить «${OLD_APP}»; удалите его вручную."
  OLD_APP=""
fi
rm -rf "$STAGED"
STAGED=""

if [[ -x "$LSREGISTER" ]]; then
  "$LSREGISTER" -f "$TARGET_PATH" >/dev/null 2>&1 || true
fi
if ! verify_output="$(codesign --verify --deep --strict "$TARGET_PATH" 2>&1)"; then
  warn "codesign --verify не прошёл:"
  printf '%s\n' "$verify_output" >&2
fi

if (( with_data )); then
  if [[ -e "$DATA_DIR" ]]; then
    data_target="$BACKUP_DIR/before-rollback-data-${ts}"
    if [[ -e "$data_target" ]]; then
      data_target="${data_target}-$$"
    fi
    info "Переношу текущие данные → $data_target"
    mv "$DATA_DIR" "$data_target"
    moved_data="$data_target"
  fi
  mkdir -p "$(dirname "$DATA_DIR")"
  info "Возвращаю данные из $data_backup"
  if ! ditto "$data_backup" "$DATA_DIR"; then
    rm -rf "$DATA_DIR" || true
    if [[ -n "$moved_data" && ! -e "$DATA_DIR" ]] && mv "$moved_data" "$DATA_DIR"; then
      moved_data=""
      die "не удалось скопировать данные из «${data_backup}». Текущие данные возвращены на место (${DATA_DIR}). Приложение уже откачено на ${backup_version:-?}. Не запускайте ${RESTORED_NAME}, пока не выясните причину (например, мало места на диске), затем повторите откат с данными."
    fi
    if [[ -n "$moved_data" ]]; then
      die "не удалось скопировать данные из «${data_backup}» и вернуть текущие. Не запускайте ${RESTORED_NAME}. Текущие данные лежат в «${moved_data}»; верните их: rm -rf \"${DATA_DIR}\" && mv \"${moved_data}\" \"${DATA_DIR}\""
    fi
    die "не удалось скопировать данные из «${data_backup}». Не запускайте ${RESTORED_NAME}, пока не повторите откат с данными."
  fi
  data_restored=1
fi

cat <<EOF

Готово: ${RESTORED_NAME} $(plist_value "$TARGET_PATH" CFBundleShortVersionString) в ${TARGET_PATH}.
Копии остаются в ${BACKUP_DIR} (посмотреть: --list); лишние можно удалить вручную.
EOF
