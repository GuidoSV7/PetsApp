#!/usr/bin/env bash
# Run from backend/ with Node 24 and PostgreSQL binaries on PATH.
set -eu
run=$(mktemp -d)
log=$run/battery.log
exec 3>&1 >"$log" 2>&1
finish() {
  code=$?
  if [[ -f $run/db/postmaster.pid ]]; then pg_ctl -D "$run/db" -m fast -w stop || code=1; fi
  echo "Backend battery: exit $code; log: $log" >&3
  exit "$code"
}
trap finish EXIT
unset DATABASE_URL TEST_DATABASE_URL PGHOST PGPORT PGPASSWORD PGUSER PGDATABASE
port=$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
node -e "console.log(require('node:crypto').randomUUID())" > "$run/password"
initdb -D "$run/db" -U postgres --auth-local=trust --auth-host=scram-sha-256 --pwfile="$run/password"
pg_ctl -D "$run/db" -o "-h 127.0.0.1 -p $port -k $run" -l "$run/postgres.log" -w start
export TEST_DATABASE_URL="postgresql://postgres:$(<"$run/password")@127.0.0.1:$port/postgres"
status=0
check() {
  echo "== $*"
  "$@" || { echo "FAILED: $*"; status=1; }
}
check node_modules/.bin/prettier --check 'src/**/*.ts' 'test/**/*.ts'
check npm run lint
check node_modules/.bin/tsc --noEmit
check npm run build
check npm run db:check
check npm test
check npm run test:e2e
exit "$status"
