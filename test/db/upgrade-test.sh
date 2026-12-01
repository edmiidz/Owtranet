#!/bin/bash
# Database install/upgrade test against a real MySQL server (CI runs this; you can too).
#
#   1. Fresh install: db/schema.sql into an empty DB → scripts/check-schema.js passes.
#   2. Upgrade: an older release's db/schema.sql (BASE_REF, default v1.0.0's commit)
#      → check-schema must FAIL and name the migrations to run → apply each of them
#      TWICE (migrations must be idempotent) → check-schema passes.
#   3. Runs test/db/gate-check.js (email notification rules) on the upgraded DB.
#
# Needs: mysql client, node with this repo's node_modules, git history for BASE_REF.
# Env:   DB_HOST (127.0.0.1) DB_PORT (3306) DB_USER (root) DB_PASSWORD
#        BASE_REF (586807e = v1.0.0)
# Creates and drops databases owt_test_fresh / owt_test_upgrade.
#
#   DB_PASSWORD=secret test/db/upgrade-test.sh

set -euo pipefail
cd "$(dirname "$0")/../.."

export DB_HOST="${DB_HOST:-127.0.0.1}" DB_PORT="${DB_PORT:-3306}" DB_USER="${DB_USER:-root}"
export MYSQL_PWD="${DB_PASSWORD:-}"
BASE_REF="${BASE_REF:-586807e}"
M=(mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER")

fresh_db() { "${M[@]}" -e "DROP DATABASE IF EXISTS $1; CREATE DATABASE $1 CHARACTER SET utf8mb4"; }
cleanup() { "${M[@]}" -e "DROP DATABASE IF EXISTS owt_test_fresh; DROP DATABASE IF EXISTS owt_test_upgrade" || true; }
trap cleanup EXIT

echo "== 1. Fresh install from db/schema.sql"
fresh_db owt_test_fresh
"${M[@]}" owt_test_fresh < db/schema.sql
DB_NAME=owt_test_fresh node scripts/check-schema.js

echo
echo "== 2. Upgrade from $BASE_REF"
fresh_db owt_test_upgrade
git show "$BASE_REF:db/schema.sql" | "${M[@]}" owt_test_upgrade
# Exercise the migration order actually printed by the schema checker. Before
# delivery_unknown existed, even a queued or failed row may already have been sent.
queue_enum=$("${M[@]}" -Ns owt_test_upgrade -e "SELECT COLUMN_TYPE FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='scheduled_emails' AND COLUMN_NAME='status'")
if [[ -n "$queue_enum" && "$queue_enum" != *connection_changed* ]]; then
  "${M[@]}" owt_test_upgrade <<'SQL'
INSERT INTO users (email,password,name,role) VALUES ('upgrade@example.invalid','','Upgrade fixture','user');
SET @owner=LAST_INSERT_ID();
INSERT INTO scheduled_emails (user_id,email_account_id,to_addr,subject,scheduled_at,status,attempts) VALUES
  (@owner,1,'recipient@example.invalid','1 queued',UTC_TIMESTAMP(),'scheduled',0),
  (@owner,1,'recipient@example.invalid','2 attempted',UTC_TIMESTAMP(),'scheduled',1),
  (@owner,1,'recipient@example.invalid','3 failed',UTC_TIMESTAMP(),'failed',1),
  (@owner,1,'recipient@example.invalid','4 in flight',UTC_TIMESTAMP(),'sending',1),
  (@owner,1,'recipient@example.invalid','5 sent',UTC_TIMESTAMP(),'sent',1);
SQL
fi
set +e
OUT=$(DB_NAME=owt_test_upgrade node scripts/check-schema.js 2>&1); CODE=$?
set -e
echo "$OUT"
MIGRATIONS=$(echo "$OUT" | grep -oE 'server/migrations/[A-Za-z0-9_.-]+\.sql' | awk '!seen[$0]++' || true)
if [ "$CODE" = "0" ]; then
  echo "(base schema already current: nothing to upgrade)"
elif [ "$CODE" != "1" ] || [ -z "$MIGRATIONS" ]; then
  echo "❌ check-schema should have exited 1 and named migrations (exit $CODE)"; exit 1
fi
for f in $MIGRATIONS; do
  for run in 1 2; do
    echo "-- applying $f (run $run)"
    "${M[@]}" owt_test_upgrade < "$f" >/dev/null
  done
done
DB_NAME=owt_test_upgrade node scripts/check-schema.js
if [[ -n "$queue_enum" && "$queue_enum" != *connection_changed* ]]; then
  attempted=delivery_unknown
  [[ "$queue_enum" != *delivery_unknown* ]] || attempted=connection_changed
  statuses=$("${M[@]}" -Ns owt_test_upgrade -e "SELECT GROUP_CONCAT(status ORDER BY subject)
    FROM scheduled_emails WHERE user_id=(SELECT id FROM users WHERE email='upgrade@example.invalid')")
  expected="connection_changed,$attempted,$attempted,delivery_unknown,sent"
  [[ "$statuses" == "$expected" ]] || { echo "Unexpected upgraded queue: $statuses (expected $expected)"; exit 1; }
  echo "Verified pending, attempted, in-flight and sent mail after migration replay"
fi

echo
echo "== 3. Email notification rules on the upgraded database"
DB_NAME=owt_test_upgrade node test/db/gate-check.js

echo
echo "✅ install + upgrade test passed"
