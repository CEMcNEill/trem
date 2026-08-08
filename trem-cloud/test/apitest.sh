#!/bin/bash
set -e
B=localhost:8787
J="Content-Type: application/json"
echo "== signup validation =="
echo -n "bad email -> "; curl -sm5 -X POST $B/api/signup -H "$J" -d '{"email":"nope","password":"longenough1"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['error'])"
echo -n "short pw  -> "; curl -sm5 -X POST $B/api/signup -H "$J" -d '{"email":"a@b.co","password":"short"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['error'])"
echo "== create two accounts =="
T1=$(curl -sm5 -X POST $B/api/signup -H "$J" -d '{"email":"alice@example.com","password":"password-a"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
T2=$(curl -sm5 -X POST $B/api/signup -H "$J" -d '{"email":"bob@example.com","password":"password-b"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
echo "alice + bob created"
echo -n "duplicate signup -> "; curl -sm5 -X POST $B/api/signup -H "$J" -d '{"email":"alice@example.com","password":"password-a"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['error'])"
echo -n "bad login -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" -X POST $B/api/login -H "$J" -d '{"email":"alice@example.com","password":"wrong-pass"}'
echo "== alice uploads a protected video =="
C=$(curl -sm5 -X POST $B/api/create -H "$J" -H "Authorization: Bearer $T1" -d '{"size":11,"type":"video/webm","name":"alice secret","password":"open-sesame"}')
ID=$(echo "$C" | python3 -c "import sys,json;print(json.load(sys.stdin)['id'])")
printf 'hello video' | curl -sm5 -X PUT "$B/api/upload/$ID" -H "Authorization: Bearer $T1" --data-binary @- -o /dev/null -w "upload -> %{http_code}\n"
echo -n "bob cannot upload to alice's slot -> "; printf 'evil' | curl -sm5 -X PUT "$B/api/upload/$ID" -H "Authorization: Bearer $T2" --data-binary @- -o /dev/null -w "%{http_code}\n"
echo -n "bob cannot delete alice's video -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" -X DELETE "$B/api/video/$ID" -H "Authorization: Bearer $T2"
echo -n "alice's list count -> "; curl -sm5 "$B/api/videos" -H "Authorization: Bearer $T1" | python3 -c "import sys,json;print(len(json.load(sys.stdin)['videos']))"
echo -n "alice usage -> "; curl -sm5 "$B/api/me" -H "Authorization: Bearer $T1" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['usedBytes'],'bytes')"
echo "== password change invalidates old sessions =="
NEW=$(curl -sm5 -X POST $B/api/me/password -H "$J" -H "Authorization: Bearer $T1" -d '{"current":"password-a","next":"password-a2"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
echo -n "old token now -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" "$B/api/me" -H "Authorization: Bearer $T1"
echo -n "new token -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" "$B/api/me" -H "Authorization: Bearer $NEW"
T1=$NEW
echo "== admin: metadata only, and no video routes =="
curl -sm5 "$B/api/admin/users" -H "X-Admin-Secret: test-admin-secret" | python3 -c "
import sys,json
d=json.load(sys.stdin)['users']
for u in d: print(' ', u['email'], '| videos:', u['videos'], '| bytes:', u['usedBytes'])
banned=[k for u in d for k in u if k in ('shareUrl','id','ids','videosList','links')]
print('  leaked video fields:', banned or 'none')"
echo "== admin deletes bob; alice untouched =="
BOB_UID=$(curl -sm5 "$B/api/admin/users" -H "X-Admin-Secret: test-admin-secret" | python3 -c "
import sys,json
print([u['uid'] for u in json.load(sys.stdin)['users'] if u['email']=='bob@example.com'][0])")
curl -sm5 -X DELETE "$B/api/admin/user/$BOB_UID" -H "X-Admin-Secret: test-admin-secret"; echo
echo -n "bob login now -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" -X POST $B/api/login -H "$J" -d '{"email":"bob@example.com","password":"password-b"}'
echo -n "alice video still up -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" "$B/v/$ID"
echo "== alice deletes her own account; her video dies with it =="
curl -sm5 -X DELETE "$B/api/me" -H "$J" -H "Authorization: Bearer $T1" -d '{"password":"password-a2"}'; echo
echo -n "alice's share page now -> "; curl -sm5 -o /dev/null -w "%{http_code}\n" "$B/v/$ID"
echo "== rate limit: 6th signup from same IP =="
for i in 1 2 3; do curl -sm5 -o /dev/null -X POST $B/api/signup -H "$J" -d "{\"email\":\"rl$i@x.co\",\"password\":\"password-$i\"}"; done
curl -sm5 -o /dev/null -w "6th signup -> %{http_code}\n" -X POST $B/api/signup -H "$J" -d '{"email":"rl6@x.co","password":"password-6"}'
