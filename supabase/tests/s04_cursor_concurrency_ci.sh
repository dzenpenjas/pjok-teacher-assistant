#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must point to the disposable local Supabase database}"
user_id="00000000-0000-4000-8000-0000000000c3"
log_a="$(mktemp)"
log_b="$(mktemp)"

cleanup() {
  result=$?
  if [[ $result -ne 0 ]]; then
    cat "$log_a" "$log_b"
  fi
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "delete from auth.users where id = '$user_id';"
  rm -f -- "$log_a" "$log_b"
  exit "$result"
}
trap cleanup EXIT

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/s04_cursor_concurrency_setup.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/s04_cursor_concurrency_a.sql >"$log_a" 2>&1 &
session_a=$!
sleep 0.5
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/s04_cursor_concurrency_b.sql >"$log_b" 2>&1 &
session_b=$!

wait "$session_a"
wait "$session_b"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/s04_cursor_concurrency_verify.sql
