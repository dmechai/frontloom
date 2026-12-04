#!/usr/bin/env bash
set -euo pipefail

repository=$1
queue=$2
cd "$repository"
compose=(docker compose --profile public)

if [[ ! -f "$queue/pending" ]]; then
    exit 0
fi
job=$(<"$queue/pending")
if [[ ! $job =~ ^[0-9a-f]{32}$ ]]; then
    rm -f -- "$queue/pending"
    exit 1
fi
backup=$(mktemp /tmp/frontloom-workspaces.XXXXXX)
finish() {
    local result=$?
    if (( result == 0 )); then
        printf 'succeeded\n' > "$queue/$job"
    else
        printf 'failed\n' > "$queue/$job"
        printf 'Deployment failed. Workspace archive: %s\n' "$backup" >&2
    fi
    rm -f -- "$queue/pending"
}
trap finish EXIT
printf 'building\n' > "$queue/$job"
"${compose[@]}" build public-workspace
"${compose[@]}" exec -T public-workspace tar -C /app/data -cf - . > "$backup"
printf 'restarting\n' > "$queue/$job"
"${compose[@]}" up -d --no-deps --no-build public-workspace
"${compose[@]}" exec -T public-workspace tar -C /app/data -xf - < "$backup"
curl -fsS --retry 10 --retry-delay 2 --retry-connrefused http://127.0.0.1:8794/api/config > /dev/null
rm -f -- "$backup"
