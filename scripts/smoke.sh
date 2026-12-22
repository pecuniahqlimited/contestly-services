#!/usr/bin/env bash
# End-to-end smoke test against a running local stack (npm run dev). Needs curl + python3.
set -e
# The ports come from the repo's .env (API_PORT), so a worktree with its own stack is checked, not main's.
ENV_FILE="$(dirname "$0")/../.env"
API_PORT=$( (grep -E '^API_PORT=' "$ENV_FILE" 2>/dev/null || true) | tail -1 | cut -d= -f2)
API="${API_URL:-http://localhost:${API_PORT:-4000}}"
H=(-s -H "x-dev-user: tunde" -H "content-type: application/json")
j() { python3 -c "import sys,json;d=json.load(sys.stdin);print($1)"; }
echo "health:   $(curl -s $API/health)"
# Every process beating and both stores up (what the external uptime monitor checks); anything else stops here.
DEEP=$(curl -s -o /dev/null -w '%{http_code}' $API/health/deep)
[ "$DEEP" = 200 ] || { echo "deep health: $DEEP"; curl -s $API/health/deep; echo; exit 1; }
echo "deep:     200 (api, worker, realtime, postgres, valkey)"
# Top up the paying users so repeat runs don't drain the seed balances (brokeuser stays broke on purpose).
for u in tunde zee; do
  echo "topup $u: $(curl -s -H "x-dev-user: $u" -H 'content-type: application/json' -X POST $API/wallet/dev-topup -d '{"nairaAmount":1000}')"
done
echo "me:       $(curl "${H[@]}" $API/me | j "d['handle'], d['wallet']")"
# Cash is 18+ (ADR 0018 §9): the host and the player confirm a date of birth (a locked one sent again is no change).
ADULT_DOB=1990-06-15
for u in tunde zee; do
  [ "$(curl -s -H "x-dev-user: $u" $API/me/demographics | j "d['ageStatus']")" = adult ] || curl -s -o /dev/null -H "x-dev-user: $u" -H 'content-type: application/json' -X PATCH $API/me/demographics -d '{"dateOfBirth":"'"$ADULT_DOB"'"}'
done
echo "age:      $(curl -s -H 'x-dev-user: zee' $API/me/demographics | j "d['ageStatus'], d['dateOfBirthLocked']")"
# A party's questions are the host's own (ADR 0020): three or more, four options each, one marked right.
QS='[{"question":"Which city is Nigeria'"'"'s capital?","options":["Lagos","Abuja","Kano","Ibadan"],"correctIndex":1},{"question":"Which river joins the Niger at Lokoja?","options":["Benue","Ogun","Cross","Kaduna"],"correctIndex":0},{"question":"Which year did Nigeria become independent?","options":["1957","1960","1963","1966"],"correctIndex":1}]'
IN3=$(date -u -v+3M +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "+3 minutes" +%Y-%m-%dT%H:%M:%SZ)
IN30=$(date -u -v+30M +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "+30 minutes" +%Y-%m-%dT%H:%M:%SZ)
# Entries are off (ADR 0020): a party is free or the host puts up a cash prize, held with the platform fee at creation.
echo "entry:    $(curl "${H[@]}" -X POST $API/parties -d '{"title":"Smoke entry","lanes":["General knowledge"],"questions":'"$QS"',"entryKobo":20000,"maxPlayers":6,"funding":"pooled","split":"winner"}' | j "d['error']")"
echo "unsafe:   $(curl "${H[@]}" -X POST $API/parties -d '{"title":"Smoke unsafe","lanes":["General knowledge"],"questions":[{"question":"Which word is rude?","options":["shit","Abuja","Kano","Ibadan"],"correctIndex":1},{"question":"Second one?","options":["A","B","C","D"],"correctIndex":0},{"question":"Third one?","options":["A","B","C","D"],"correctIndex":0}],"entryKobo":0,"maxPlayers":6,"funding":"pooled","split":"winner"}' | j "d['error'], d['details']")"
PID=$(curl "${H[@]}" -X POST $API/parties -d '{"title":"Smoke test party","lanes":["General knowledge"],"questions":'"$QS"',"funding":"host","prizeKind":"cash","hostPoolKobo":50000,"entryKobo":0,"maxPlayers":6,"split":"70_30","startsAt":"'"$IN3"'"}' | j "d['id']")
echo "created:  $PID"
echo "host:     $(curl -s -H 'x-dev-user: tunde' -X POST $API/parties/$PID/join)"
echo "set:      $(curl "${H[@]}" $API/parties/$PID/questions | j "len(d['questions']), [q['correctIndex'] for q in d['questions']]")"
echo "not host: $(curl -s -H 'x-dev-user: zee' $API/parties/$PID/questions)"
# A prize party refuses someone who hasn't said their age, and someone under 18; free parties don't ask.
MINOR_DOB="$(( $(date +%Y) - 12 ))-01-01"
curl -s -o /dev/null -H 'x-dev-user: smokeyoung' -H 'content-type: application/json' -X PATCH $API/me/demographics -d '{"dateOfBirth":"'"$MINOR_DOB"'"}'
echo "unsaid:   $(curl -s -H 'x-dev-user: smokeunsaid' -X POST $API/parties/$PID/join | j "d['error']")"
echo "under 18: $(curl -s -H 'x-dev-user: smokeyoung' -X POST $API/parties/$PID/join | j "d['error']")"
echo "join zee: $(curl -s -H 'x-dev-user: zee' -X POST $API/parties/$PID/join)"
echo "replay:   $(curl -s -H 'x-dev-user: zee' -X POST $API/parties/$PID/join)"
echo "bad id:   $(curl -s -H 'x-dev-user: zee' -X POST $API/parties/nope/join)"
# Leaving (more than 2 minutes before the start): a retry answers the same, the host can't.
echo "leave:    $(curl -s -H 'x-dev-user: zee' -X POST $API/parties/$PID/leave)"
echo "again:    $(curl -s -H 'x-dev-user: zee' -X POST $API/parties/$PID/leave)"
echo "host:     $(curl -s -H 'x-dev-user: tunde' -X POST $API/parties/$PID/leave)"
echo "rejoin:   $(curl -s -H 'x-dev-user: zee' -X POST $API/parties/$PID/join)"
# The host cancels their own party: the held prize released, a retry answers the same, nobody else may.
CID=$(curl "${H[@]}" -X POST $API/parties -d '{"title":"Smoke cancel","lanes":["General knowledge"],"questions":'"$QS"',"funding":"host","prizeKind":"cash","hostPoolKobo":50000,"entryKobo":0,"maxPlayers":6,"split":"winner","startsAt":"'"$IN30"'"}' | j "d['id']")
curl -s -H 'x-dev-user: zee' -X POST $API/parties/$CID/join >/dev/null
echo "not host: $(curl -s -H 'x-dev-user: zee' -H 'content-type: application/json' -X POST $API/parties/$CID/cancel -d '{}')"
echo "cancel:   $(curl "${H[@]}" -X POST $API/parties/$CID/cancel -d '{"reason":"smoke"}')"
echo "again:    $(curl "${H[@]}" -X POST $API/parties/$CID/cancel -d '{}')"
echo "detail:   $(curl "${H[@]}" $API/parties/$PID | j "d['status'], d['playerCount'], d['questions']")"
# Party templates (ADR 0020): a head start; the host still writes and marks every answer.
TV=$(curl "${H[@]}" $API/party-templates | j "d['version']")
TID=$(curl "${H[@]}" $API/party-templates | j "d['templates'][0]['id'] if d['templates'] else ''")
echo "templates: $(curl "${H[@]}" $API/party-templates | j "len(d['templates']), [t['id'] for t in d['templates']]")"
if [ -n "$TID" ]; then
  echo "tpl:      $(curl "${H[@]}" -X POST $API/parties -d '{"template":{"id":"'"$TID"'","version":'"$TV"'},"title":"Smoke template","lanes":["General knowledge"],"questions":'"$QS"',"entryKobo":0,"maxPlayers":6,"funding":"pooled","split":"winner"}' | j "d['title'], d['coverEmoji'], d['questions']")"
fi
echo "climb:    $(curl "${H[@]}" $API/climb | j "d['ladder']['version'], len(d['ladder']['stages']), d['week']['week']")"
RUN=$(curl "${H[@]}" -X POST $API/climb/runs | j "d['run']['id'], d['round']['type']")
echo "run:      $RUN"
echo "board:    $(curl "${H[@]}" "$API/climb/leaderboard?board=friends" | j "d['board'], len(d['rows'])")"
# Payments with the mock provider: a top-up paid on the mock checkout is credited by the worker, never by polling.
TREF=$(curl "${H[@]}" -X POST $API/wallet/topups -d '{"amountKobo":50000}' | j "d['reference']")
echo "topup:    $TREF $(curl "${H[@]}" $API/wallet/topups/$TREF | j "d['status']")"
echo "checkout: $(curl -s -H 'content-type: application/json' -X POST $API/payments/mock/checkout/$TREF -d '{"action":"pay"}' | j "d['deliveries']")"
sleep 3
echo "credited: $(curl "${H[@]}" $API/wallet/topups/$TREF | j "d['status'], d['creditedAt'] is not None")"
echo "bad sig:  $(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H 'x-mock-signature: 00' -X POST $API/webhooks/mock -d '{"event":"topup.paid","data":{}}')"
echo "payments: $(curl "${H[@]}" $API/admin/payments | j "d['settings']['collections'], d['topups']")"
# Admin roles (19 Dec 2026): who holds one, and Contestly's prize month (platform money).
echo "admins:   $(curl "${H[@]}" $API/admin/admins | j "d['superAdminCount'], [(a['handle'], a['role']) for a in d['admins']][:3]")"
echo "official: $(curl "${H[@]}" $API/admin/official-prizes | j "d['month'], d['config'], d['spentKobo']")"
# Who can invite you to crews, and the admin's test push (22 Dec 2026): each device's result, nothing on a phone with the log provider.
echo "privacy:  $(curl -s -H 'x-dev-user: zee' $API/me/privacy | j "d['crewInvitesFrom']")"
ZEE=$(curl -s -H 'x-dev-user: zee' $API/me | j "d['id']")
echo "push:     $(curl "${H[@]}" -X POST $API/admin/push/test -d '{"userId":"'"$ZEE"'"}' | j "d['provider'], [x['outcome'] for x in d['devices']]")"
echo "In ~3 min the worker will flip this party to 'live'. Watch the worker log, then: curl -H 'x-dev-user: tunde' $API/parties/$PID"
