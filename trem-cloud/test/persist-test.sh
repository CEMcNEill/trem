#!/bin/bash
B=localhost:8787
J="Content-Type: application/json"
START="node --experimental-sqlite ../server.mjs"

DATA_DIR=/tmp/loon-p2 ADMIN_SECRET=test-admin-secret TRUST_TAILSCALE=1 \
  $START > /tmp/p2a.log 2>&1 &
SRV=$!; sleep 1.5
echo "(no TOKEN_SECRET in env — server should generate + persist one)"
T=$(curl -sm5 -X POST $B/api/signup -H "$J" -d '{"email":"keeper@example.com","password":"password-k"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
C=$(curl -sm5 -X POST $B/api/create -H "$J" -H "Authorization: Bearer $T" -d '{"size":23,"type":"video/webm","name":"survives restarts","password":"persist1"}')
ID=$(echo "$C" | python3 -c "import sys,json;print(json.load(sys.stdin)['id'])")
printf 'persistent video bytes!' | curl -sm5 -X PUT "$B/api/upload/$ID" -H "Authorization: Bearer $T" --data-binary @- -o /dev/null -w "upload -> %{http_code}\n"
echo -n "tailscale login (trust on) -> "; curl -sm5 -X POST $B/api/tailscale-login -H "Tailscale-User-Login: chris@github" | python3 -c "import sys,json;print(json.load(sys.stdin).get('email','FAIL'))"

echo "----- kill + restart (same data dir, still no TOKEN_SECRET env) -----"
kill $SRV; sleep 0.8
DATA_DIR=/tmp/loon-p2 ADMIN_SECRET=test-admin-secret $START > /tmp/p2b.log 2>&1 &
SRV=$!; sleep 1.5
echo -n "old session still valid -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" $B/api/me -H "Authorization: Bearer $T"
echo -n "fresh login -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" -X POST $B/api/login -H "$J" -d '{"email":"keeper@example.com","password":"password-k"}'
TOK=$(curl -sm5 -X POST "$B/api/unlock/$ID" -H "$J" -d '{"password":"persist1"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
echo -n "full video after restart -> "; curl -sm5 "$B/api/file/$ID?t=$TOK"; echo
echo -n "range 11-15 -> "; curl -sm5 -H "Range: bytes=11-15" "$B/api/file/$ID?t=$TOK"; echo " ($(curl -sm5 -H "Range: bytes=11-15" -o /dev/null -w '%{http_code}' "$B/api/file/$ID?t=$TOK"))"
echo -n "share page -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" "$B/v/$ID"
echo -n "tailscale trust OFF now -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" -X POST $B/api/tailscale-login -H "Tailscale-User-Login: chris@github"
echo "disk:"; ls /tmp/loon-p2 /tmp/loon-p2/videos
kill $SRV 2>/dev/null
