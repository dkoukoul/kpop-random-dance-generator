#!/usr/bin/env bash
#
# Outside watchdog: tells the owner on Telegram when the site is down or the
# disk is nearly full. The app's own watchdog (src/services/watchdog.ts)
# covers YouTube problems, but it can't report that the app itself is dead.
#
# One message when a problem starts, one when it clears (state in logs/).
# Reads TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID from .env.
#
# Usage: healthcheck.sh          run the checks (cron, every 5 minutes)
#        healthcheck.sh --test   send a test message, to check the Telegram setup

set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_DIR="$PROJECT_DIR/logs/healthcheck"
SITE="kpopgenerator.cloud"
URL="http://localhost:3000/"
DISK_LIMIT_PCT=90

mkdir -p "$STATE_DIR"

# Read just the two values; never source .env as a script.
env_value() {
  grep -E "^$1=" "$PROJECT_DIR/.env" 2>/dev/null | tail -n 1 | cut -d= -f2- | sed -E 's/^["'\'']//; s/["'\'']$//'
}
TOKEN="$(env_value TELEGRAM_BOT_TOKEN)"
CHAT_ID="$(env_value TELEGRAM_CHAT_ID)"

send() {
  echo "$(date '+%Y-%m-%d %H:%M:%S') $1" >> "$STATE_DIR/alerts.log"
  [[ -z "$TOKEN" || -z "$CHAT_ID" ]] && return 0
  curl -s -m 15 -o /dev/null -w '%{http_code}' \
    "https://api.telegram.org/bot${TOKEN}/sendMessage" \
    --data-urlencode "chat_id=${CHAT_ID}" \
    --data-urlencode "text=$1" \
    -d disable_web_page_preview=true
}

if [[ "${1:-}" == "--test" ]]; then
  [[ -z "$TOKEN" || -z "$CHAT_ID" ]] && { echo "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing in .env" >&2; exit 1; }
  code=$(send "🐶 $SITE watchdog test: Telegram alerts work.")
  echo "Telegram answered HTTP $code"
  [[ "$code" == "200" ]]
  exit $?
fi

# report <name> <failing:0|1> <problem message> <recovered message>
report() {
  local flag="$STATE_DIR/$1.down"
  if [[ "$2" == "1" && ! -f "$flag" ]]; then
    touch "$flag"
    send "$3" >/dev/null
  elif [[ "$2" == "0" && -f "$flag" ]]; then
    rm -f "$flag"
    send "$4" >/dev/null
  fi
}

# Site: two tries 20 s apart, so a restart in progress isn't reported.
# In maintenance mode the site answers 503 on purpose; any answer is fine then.
site_down=1
curl_ok="-sf"
[[ "$(env_value MAINTENANCE_MODE)" == "true" ]] && curl_ok="-s"
for attempt in 1 2; do
  if curl $curl_ok -m 10 -o /dev/null "$URL"; then site_down=0; break; fi
  [[ $attempt -eq 1 ]] && sleep 20
done
service_state="$(systemctl is-active kpop-generator 2>/dev/null || true)"
report site "$site_down" \
  "🔴 $SITE is DOWN: $URL does not answer (service: $service_state). Check: journalctl -u kpop-generator -n 50" \
  "✅ $SITE is back up."

# Disk: a full disk breaks every download and mix.
used_pct=$(df --output=pcent "$PROJECT_DIR" | tail -n 1 | tr -dc '0-9')
disk_full=0
[[ "${used_pct:-0}" -ge $DISK_LIMIT_PCT ]] && disk_full=1
report disk "$disk_full" \
  "🟠 $SITE: disk is ${used_pct}% full. Mixes will fail when it fills up. Check temp/ and logs." \
  "✅ $SITE: disk usage is back to ${used_pct}%."

exit 0
