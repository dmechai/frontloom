#!/usr/bin/env bash
set -euo pipefail

recipes=$1
queue=$2

if [[ ! -f "$queue/pending" ]]; then
    exit 0
fi
read -r job recipe < "$queue/pending"
if [[ ! $job =~ ^[0-9a-f]{32}$ ]]; then
    rm -f -- "$queue/pending"
    exit 1
fi
finish() {
    local result=$?
    if (( result == 0 )); then
        printf 'succeeded\n' > "$queue/$job"
    else
        printf 'failed\n' > "$queue/$job"
    fi
    rm -f -- "$queue/pending"
}
trap finish EXIT
if [[ ! $recipe =~ ^[a-z][a-z0-9-]*$ || ! -x "$recipes/$recipe" ]]; then
    printf 'Deployment recipe is unavailable: %s\n' "$recipe" >&2
    exit 1
fi
printf 'building\n' > "$queue/$job"
"$recipes/$recipe"
