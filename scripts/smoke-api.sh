#!/usr/bin/env bash
set -euo pipefail

# Run against a disposable local stack. Pass the app's host port if it differs.
port=${1:-3000}
if [[ $# -gt 1 || ! $port =~ ^[0-9]{1,5}$ ]] || (( 10#$port < 1 || 10#$port > 65535 )); then
  echo "Usage: $0 [local-app-port]" >&2
  exit 2
fi

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
example=$(jq -c '{title, plan, query}' "$repo/examples/plans/01-sequential-scan.json")
plans_url="http://127.0.0.1:$port/api/plans"
response=$(mktemp)
trap 'rm -f -- "$response"' EXIT

request() {
  local expected=$1 method=$2 url=$3 status
  shift 3
  status=$(curl --disable --noproxy '*' --silent --show-error --max-time 10 \
    --output "$response" --write-out '%{http_code}' --request "$method" "$url" "$@")
  if [[ $status != "$expected" ]]; then
    echo "$method $url returned HTTP $status, expected $expected" >&2
    return 1
  fi
}

request 201 POST "$plans_url" --header 'Content-Type: application/json' --data "$example"
id=$(jq -er '.id | strings | select(test("^[0-9a-f-]+$"))' "$response")
delete_key=$(jq -er '.deleteKey | strings | select(test("^[0-9a-f]+$"))' "$response")
plan_url="$plans_url/$id"

request 200 GET "$plan_url"
match=0
jq -e --arg id "$id" --argjson example "$example" \
  '.id == $id and ({title, plan, query} == $example) and (has("deleteKey") | not)' \
  "$response" >/dev/null || match=$?

request 204 DELETE "$plan_url" --header "x-delete-key: $delete_key"
request 404 GET "$plan_url"
if (( match != 0 )); then
  echo 'Fetched plan did not match the submitted example or exposed its delete key' >&2
  exit 1
fi
echo 'Plan create, fetch, delete, and 404 checks passed'
