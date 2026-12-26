#!/usr/bin/env bash
# Проверка API живого clowder-server через curl (после install.sh).
#
#   SETUP_CODE='clowder:setup:1:…' bash server/scripts/smoke.sh https://clowder.example.com
#   bash server/scripts/smoke.sh https://… --setup-code-cmd 'ssh user@your-vps cat /root/clowder-setup-code.txt'
#
# Код первого входа одноразовый: скрипт регистрирует им админа, затем
# проходит регистрацию, проект, приглашения, роли, запись ревизий,
# конфликт, удаление участника, смену ключа, журнал и SSE. Всё, что клиент
# шифрует или выводит из пароля, здесь — случайные байты: сервер их не читает.
# Токены и коды не печатаются. Нужны curl и python3.
set -euo pipefail

BASE="${1:?адрес сервера, например https://clowder.example.com}"
BASE="${BASE%/}"
shift
CODE_CMD=""
while (($# > 0)); do
  case "$1" in
    --setup-code-cmd) CODE_CMD="${2:?}"; shift ;;
    *) echo "неизвестный параметр $1" >&2; exit 2 ;;
  esac
  shift
done

WORK="$(mktemp -d)"
SSE_PID=""
# shellcheck disable=SC2317,SC2329 # called by the EXIT trap (SC2317: ShellCheck 0.9)
cleanup() {
  if [[ -n "$SSE_PID" ]]; then
    kill "$SSE_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK"
  return 0
}
trap cleanup EXIT

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$*"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$*"; }

rb() { python3 -c "import os,base64,sys;print(base64.urlsafe_b64encode(os.urandom(int(sys.argv[1]))).rstrip(b'=').decode())" "$1"; }
sha_b64() { python3 -c "import hashlib,base64,sys;print(base64.urlsafe_b64encode(hashlib.sha256(base64.urlsafe_b64decode(sys.argv[1]+'==')).digest()).rstrip(b'=').decode())" "$1"; }
# jget FILE path.to.key — a field of a JSON response ('' if absent).
jget() {
  python3 - "$1" "$2" <<'PY'
import json, sys
try:
    v = json.load(open(sys.argv[1]))
except Exception:
    print(""); sys.exit()
for k in sys.argv[2].split("."):
    if isinstance(v, list):
        v = v[int(k)] if k.isdigit() and int(k) < len(v) else None
    elif isinstance(v, dict):
        v = v.get(k)
    else:
        v = None
print("" if v is None else (json.dumps(v) if isinstance(v, (dict, list, bool)) else v))
PY
}

# api METHOD PATH TOKEN [JSON] — body in $WORK/body, prints the status.
api() {
  local method="$1" path="$2" token="$3" data="${4:-}"
  local args=(-sS -o "${WORK}/body" -w '%{http_code}' -X "$method" --max-time 30)
  [[ -n "$token" ]] && args+=(-H "Authorization: Bearer ${token}")
  [[ -n "$data" ]] && args+=(-H 'Content-Type: application/json' --data "$data")
  curl "${args[@]}" "${BASE}${path}"
}

# expect STATUS WHAT METHOD PATH TOKEN [JSON]
expect() {
  local want="$1" what="$2"
  shift 2
  local got
  got="$(api "$@")"
  if [[ "$got" == "$want" ]]; then
    ok "${what} → ${got}"
  else
    bad "${what} → ${got} (ждали ${want}): $(head -c 300 "${WORK}/body")"
  fi
}

check() { # check WHAT ACTUAL EXPECTED
  if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1: «$2», ждали «$3»"; fi
}

register_body() { # name authHash [extra JSON fields]
  cat <<EOF
{"username":"$1","displayName":"Smoke $1","kdf":{"alg":"argon2id","m":65536,"t":3,"p":1},
 "salt":"$(rb 16)","authHash":"$2","recoveryHash":"$(rb 32)","wrappedAccountKey":"$(rb 60)",
 "wrappedAccountKeyRecovery":"$(rb 60)","boxPub":"$(rb 32)","signPub":"$(rb 32)","privateKeysEnc":"$(rb 120)",
 "deviceName":"smoke.sh"${3:-}}
EOF
}

# ,"invite":{...} for register_body (printf: no brace expansion of {a,b}).
invite_field() { printf ',"invite":{"id":"%s","token":"%s"}' "$1" "$2"; }

# Invite: token to the server only as a hash; prints "id token".
make_invite() { # owner_token project role key_version
  local token hash
  token="$(rb 16)"
  hash="$(sha_b64 "$token")"
  api POST "/v1/projects/$2/invites" "$1" "{\"role\":\"$3\",\"tokenHash\":\"${hash}\",\"keyVersion\":$4,\"keyBlobEnc\":\"$(rb 120)\"}" >/dev/null
  echo "$(jget "${WORK}/body" id) ${token}"
}

SUFFIX="$(python3 -c 'import secrets;print(secrets.token_hex(3))')"
echo "Сервер: ${BASE} (имена учёток с суффиксом ${SUFFIX})"

echo "1. Сервер"
expect 200 "GET /v1/info" GET /v1/info ""
check "имя сервера" "$(jget "${WORK}/body" name)" "clowder-server"
INSTANCE="$(jget "${WORK}/body" instanceId)"
if [[ "$BASE" == https://* ]]; then
  hdrs="$(curl -sSI --max-time 15 "${BASE}/v1/info")"
  if [[ "$hdrs" == *"strict-transport-security"* || "$hdrs" == *"Strict-Transport-Security"* ]]; then ok "HSTS"; else bad "нет HSTS"; fi
fi
expect 200 "prelogin неизвестного имени" POST /v1/auth/prelogin "" '{"username":"nobody-'"$SUFFIX"'"}'
SALT1="$(jget "${WORK}/body" salt)"
api POST /v1/auth/prelogin "" '{"username":"nobody-'"$SUFFIX"'"}' >/dev/null
check "ложная соль постоянная" "$(jget "${WORK}/body" salt)" "$SALT1"

echo "2. Регистрация и вход"
if [[ -z "${SETUP_CODE:-}" && -n "$CODE_CMD" ]]; then
  SETUP_CODE="$(bash -c "$CODE_CMD")"
fi
[[ -n "${SETUP_CODE:-}" ]] || { echo "нужен SETUP_CODE или --setup-code-cmd" >&2; exit 2; }
RAW_CODE="$(python3 -c "import base64,json,sys;s=sys.argv[1].strip();p=s.split(':',3);print(json.loads(base64.urlsafe_b64decode(p[3]+'=='))['code'] if s.startswith('clowder:setup:1:') else s)" "$SETUP_CODE")"
OWNER="owner-${SUFFIX}"
OWNER_AUTH="$(rb 32)"
expect 201 "регистрация админа по коду первого входа" POST /v1/auth/register "" "$(register_body "$OWNER" "$OWNER_AUTH" ",\"setupCode\":\"${RAW_CODE}\"")"
check "роль на сервере" "$(jget "${WORK}/body" serverRole)" "admin"
expect 403 "тот же код второй раз" POST /v1/auth/register "" "$(register_body "x-${SUFFIX}" "$(rb 32)" ",\"setupCode\":\"${RAW_CODE}\"")"
expect 401 "вход с неверным authHash" POST /v1/auth/login "" "{\"username\":\"${OWNER}\",\"authHash\":\"$(rb 32)\",\"deviceName\":\"smoke\"}"
expect 200 "вход владельца" POST /v1/auth/login "" "{\"username\":\"${OWNER}\",\"authHash\":\"${OWNER_AUTH}\",\"deviceName\":\"smoke\"}"
T_OWNER="$(jget "${WORK}/body" token)"
expect 200 "список устройств" GET /v1/devices "$T_OWNER"
check "устройств у владельца" "$(python3 -c "import json;print(len(json.load(open('${WORK}/body'))['devices']))")" "2"

echo "3. Проект"
expect 400 "id проекта не 32 hex" POST /v1/projects "$T_OWNER" "{\"id\":\"AAAAAAAAAAAAAAAAAAAAAAAA\",\"metaEnc\":\"$(rb 80)\",\"wrappedKey\":\"$(rb 80)\",\"keyBindingEnc\":\"$(rb 100)\"}"
PID_NEW="$(python3 -c 'import secrets;print(secrets.token_hex(16))')"
expect 201 "создать проект" POST /v1/projects "$T_OWNER" "{\"id\":\"${PID_NEW}\",\"metaEnc\":\"$(rb 80)\",\"wrappedKey\":\"$(rb 80)\",\"keyBindingEnc\":\"$(rb 100)\"}"
P="$(jget "${WORK}/body" id)"
check "роль создателя" "$(jget "${WORK}/body" role)" "owner"

echo "4. Приглашения и роли"
read -r INV_ID INV_TOKEN < <(make_invite "$T_OWNER" "$P" editor 1)
IVAN="ivan-${SUFFIX}"
expect 201 "регистрация редактора по приглашению" POST /v1/auth/register "" "$(register_body "$IVAN" "$(rb 32)" "$(invite_field "$INV_ID" "$INV_TOKEN")")"
T_IVAN="$(jget "${WORK}/body" token)"
check "роль из приглашения" "$(jget "${WORK}/body" joined.role)" "editor"
expect 204 "редактор кладёт свою обёртку ключа" PUT "/v1/projects/${P}/members/me/key" "$T_IVAN" "{\"keyVersion\":1,\"wrappedKey\":\"$(rb 80)\",\"keyBindingEnc\":\"$(rb 100)\"}"
expect 403 "приглашение одноразовое" POST /v1/auth/register "" "$(register_body "y-${SUFFIX}" "$(rb 32)" "$(invite_field "$INV_ID" "$INV_TOKEN")")"
read -r INV2_ID INV2_TOKEN < <(make_invite "$T_OWNER" "$P" viewer 1)
PYOTR="pyotr-${SUFFIX}"
expect 201 "регистрация наблюдателя по приглашению" POST /v1/auth/register "" "$(register_body "$PYOTR" "$(rb 32)" "$(invite_field "$INV2_ID" "$INV2_TOKEN")")"
T_PYOTR="$(jget "${WORK}/body" token)"
PYOTR_ID="$(jget "${WORK}/body" accountId)"
expect 403 "редактор не может приглашать" POST "/v1/projects/${P}/invites" "$T_IVAN" "{\"role\":\"viewer\",\"tokenHash\":\"$(rb 32)\",\"keyVersion\":1,\"keyBlobEnc\":\"$(rb 120)\"}"
expect 200 "участники проекта" GET "/v1/projects/${P}/members" "$T_PYOTR"
check "участников" "$(python3 -c "import json;print(len(json.load(open('${WORK}/body'))['members']))")" "3"

echo "5. SSE"
curl -sSN --max-time 120 -H "Authorization: Bearer ${T_PYOTR}" "${BASE}/v1/events" >"${WORK}/sse" 2>/dev/null &
SSE_PID=$!
sleep 2
if grep -q '^event: hello' "${WORK}/sse"; then ok "SSE: hello"; else bad "SSE: нет hello"; fi

echo "6. Предметы и ревизии"
ITEM_V1="$(rb 300)"
expect 200 "редактор пишет новый предмет (ревизия 1)" POST "/v1/projects/${P}/batch" "$T_IVAN" "{\"keyVersion\":1,\"ops\":[{\"op\":\"put\",\"itemId\":\"host-${SUFFIX}\",\"baseRevision\":0,\"ciphertext\":\"${ITEM_V1}\"}]}"
check "ревизия" "$(jget "${WORK}/body" results.0.revision)" "1"
expect 403 "наблюдатель писать не может" POST "/v1/projects/${P}/batch" "$T_PYOTR" "{\"keyVersion\":1,\"ops\":[{\"op\":\"put\",\"itemId\":\"x\",\"baseRevision\":0,\"ciphertext\":\"$(rb 10)\"}]}"
expect 200 "владелец правит (ревизия 2)" POST "/v1/projects/${P}/batch" "$T_OWNER" "{\"keyVersion\":1,\"ops\":[{\"op\":\"put\",\"itemId\":\"host-${SUFFIX}\",\"baseRevision\":1,\"ciphertext\":\"$(rb 300)\"}]}"
expect 409 "правка от старой ревизии — конфликт" POST "/v1/projects/${P}/batch" "$T_IVAN" "{\"keyVersion\":1,\"ops\":[{\"op\":\"put\",\"itemId\":\"host-${SUFFIX}\",\"baseRevision\":1,\"ciphertext\":\"$(rb 300)\"}]}"
check "текущая ревизия в ответе" "$(jget "${WORK}/body" conflicts.0.revision)" "2"
expect 200 "удаление — надгробие (ревизия 3)" POST "/v1/projects/${P}/batch" "$T_IVAN" "{\"keyVersion\":1,\"ops\":[{\"op\":\"delete\",\"itemId\":\"host-${SUFFIX}\",\"baseRevision\":2,\"ciphertext\":\"$(rb 40)\"}]}"
expect 200 "откат к ревизии 1 (ревизия 4)" POST "/v1/projects/${P}/batch" "$T_OWNER" "{\"keyVersion\":1,\"ops\":[{\"op\":\"put\",\"itemId\":\"host-${SUFFIX}\",\"baseRevision\":3,\"ciphertext\":\"${ITEM_V1}\",\"restoredFrom\":1}]}"
expect 200 "изменения с курсора 0" GET "/v1/projects/${P}/changes?since=0" "$T_PYOTR"
check "текущая версия после отката" "$(jget "${WORK}/body" changes.0.ciphertext)" "$ITEM_V1"
check "курсор проекта" "$(jget "${WORK}/body" projectSeq)" "4"
expect 200 "история предмета" GET "/v1/projects/${P}/items/host-${SUFFIX}/revisions" "$T_PYOTR"
check "ревизий в истории" "$(python3 -c "import json;print(len(json.load(open('${WORK}/body'))['revisions']))")" "4"
check "откат помечен" "$(jget "${WORK}/body" revisions.0.restoredFrom)" "1"

echo "7. Роли, удаление участника, смена ключа"
expect 204 "наблюдатель → редактор" PATCH "/v1/projects/${P}/members/${PYOTR_ID}" "$T_OWNER" '{"role":"editor"}'
expect 200 "теперь пишет" POST "/v1/projects/${P}/batch" "$T_PYOTR" "{\"keyVersion\":1,\"ops\":[{\"op\":\"put\",\"itemId\":\"key-${SUFFIX}\",\"baseRevision\":0,\"ciphertext\":\"$(rb 200)\"}]}"
api GET "/v1/projects/${P}/members" "$T_OWNER" >/dev/null
IVAN_ID="$(python3 -c "import json;print([m['accountId'] for m in json.load(open('${WORK}/body'))['members'] if m['username']=='${IVAN}'][0])")"
expect 204 "владелец удаляет редактора" DELETE "/v1/projects/${P}/members/${IVAN_ID}" "$T_OWNER"
expect 403 "удалённому — 403 removed" GET "/v1/projects/${P}" "$T_IVAN"
check "код ответа удалённому" "$(jget "${WORK}/body" error)" "removed"
expect 200 "проект ждёт смены ключа" GET "/v1/projects/${P}" "$T_OWNER"
check "rotationPending" "$(jget "${WORK}/body" rotationPending)" "true"
OWNER_ID="$(jget "${WORK}/body" createdBy)"
api GET "/v1/projects/${P}/members" "$T_OWNER" >/dev/null
MEMBERS_EPOCH="$(jget "${WORK}/body" membersEpoch)"
ITEMS="$(api GET "/v1/projects/${P}/changes?since=0" "$T_OWNER" >/dev/null; python3 -c "
import json,os,base64
ch=json.load(open('${WORK}/body'))['changes']
print(json.dumps([{'itemId':c['itemId'],'revision':c['revision'],'ciphertext':base64.urlsafe_b64encode(os.urandom(60)).rstrip(b'=').decode()} for c in ch]))")"
expect 200 "смена ключа (v2)" POST "/v1/projects/${P}/rotate" "$T_OWNER" "{\"fromKeyVersion\":1,\"membersEpoch\":${MEMBERS_EPOCH},\"metaEnc\":\"$(rb 80)\",\"wraps\":[{\"accountId\":\"${OWNER_ID}\",\"wrappedKey\":\"$(rb 80)\"},{\"accountId\":\"${PYOTR_ID}\",\"wrappedKey\":\"$(rb 80)\"}],\"items\":${ITEMS}}"
check "новая версия ключа" "$(jget "${WORK}/body" keyVersion)" "2"
expect 409 "запись под старым ключом" POST "/v1/projects/${P}/batch" "$T_PYOTR" "{\"keyVersion\":1,\"ops\":[{\"op\":\"put\",\"itemId\":\"z\",\"baseRevision\":0,\"ciphertext\":\"$(rb 10)\"}]}"
expect 200 "журнал проекта" GET "/v1/projects/${P}/audit?limit=50" "$T_OWNER"
ACTIONS="$(python3 -c "import json;print(' '.join(sorted({e['action'] for e in json.load(open('${WORK}/body'))['entries']})))")"
for a in project.create invite.create invite.use item.write item.delete item.restore role.change member.remove key.rotate; do
  if [[ " ${ACTIONS} " == *" ${a} "* ]]; then ok "журнал: ${a}"; else bad "журнал: нет ${a}"; fi
done

echo "8. SSE — что пришло наблюдателю"
sleep 1
for ev in changes members rotated; do
  if grep -q "^event: ${ev}" "${WORK}/sse"; then ok "SSE: ${ev}"; else bad "SSE: нет ${ev}"; fi
done
if grep -q "\"project\":\"${P}\"" "${WORK}/sse"; then ok "SSE: события про этот проект"; else bad "SSE: нет id проекта"; fi
if grep -q "ciphertext" "${WORK}/sse"; then bad "SSE несёт содержимое"; else ok "SSE без содержимого"; fi

echo "9. Потеря устройства и новые ключи учётки"
expect 200 "второе устройство владельца" POST /v1/auth/login "" "{\"username\":\"${OWNER}\",\"authHash\":\"${OWNER_AUTH}\",\"deviceName\":\"lost laptop\"}"
LOST_ID="$(jget "${WORK}/body" sessionId)"
expect 204 "завершить сессию потерянного устройства (?lost=1)" DELETE "/v1/devices/${LOST_ID}?lost=1" "$T_OWNER"
expect 200 "проект после потери устройства" GET "/v1/projects/${P}" "$T_OWNER"
check "rotationSuggested" "$(jget "${WORK}/body" rotationSuggested)" "true"
NEW_BOX="$(rb 32)"
expect 401 "новые ключи без верного пароля" POST /v1/account/keys "$T_OWNER" "{\"authHash\":\"$(rb 32)\",\"boxPub\":\"${NEW_BOX}\",\"signPub\":\"$(rb 32)\",\"privateKeysEnc\":\"$(rb 150)\",\"wrappedAccountKey\":\"$(rb 60)\",\"wrappedAccountKeyRecovery\":\"$(rb 60)\"}"
expect 200 "новые ключи учётки с обёрткой проекта" POST /v1/account/keys "$T_OWNER" "{\"authHash\":\"${OWNER_AUTH}\",\"boxPub\":\"${NEW_BOX}\",\"signPub\":\"$(rb 32)\",\"privateKeysEnc\":\"$(rb 150)\",\"wrappedAccountKey\":\"$(rb 60)\",\"wrappedAccountKeyRecovery\":\"$(rb 60)\",\"wraps\":[{\"projectId\":\"${P}\",\"keyVersion\":2,\"wrappedKey\":\"$(rb 80)\"}]}"
expect 200 "учётка после смены ключей" GET /v1/account "$T_OWNER"
check "новый boxPub" "$(jget "${WORK}/body" boxPub)" "$NEW_BOX"

echo "10. Удаление проекта"
expect 403 "редактор не может удалить проект" DELETE "/v1/projects/${P}" "$T_PYOTR"
expect 204 "владелец удаляет проект" DELETE "/v1/projects/${P}" "$T_OWNER"
expect 404 "проекта больше нет" GET "/v1/projects/${P}" "$T_OWNER"
sleep 1
if grep -q "^event: removed" "${WORK}/sse"; then ok "SSE: removed"; else bad "SSE: нет removed"; fi

echo "11. Выход"
expect 204 "выход" POST /v1/auth/logout "$T_PYOTR"
expect 401 "токен после выхода" GET /v1/account "$T_PYOTR"
expect 204 "выход владельца" POST /v1/auth/logout "$T_OWNER"
api GET /v1/info "" >/dev/null
check "instanceId не изменился" "$(jget "${WORK}/body" instanceId)" "$INSTANCE"

echo
echo "Итого: ${PASS} ok, ${FAIL} FAIL"
if ((FAIL > 0)); then exit 1; fi
exit 0
