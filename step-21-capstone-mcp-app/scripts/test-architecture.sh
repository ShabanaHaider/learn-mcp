#!/usr/bin/env bash
# Proves the architecture check can FAIL. For each rule it copies src/ and widgets/ to a temporary
# folder, plants one violation there (your real files are never touched), and expects
# scripts/check-architecture.sh to fail and to name that rule. A check that never fails protects nothing.
#   npm run architecture:selftest
set -u
here="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
problems=0

# plant NAME RULE 'shell commands run inside the copy'
plant() {
  local name="$1" rule="$2" commands="$3" work="$tmp/$1"
  mkdir -p "$work/scripts"
  cp -r "$here/src" "$here/widgets" "$work/"
  cp "$here/scripts/check-architecture.sh" "$work/scripts/"
  rm -rf "$work/src/generated"
  (cd "$work" && eval "$commands")
  local output
  output=$(bash "$work/scripts/check-architecture.sh" 2>&1); local status=$?
  if [ "$status" -ne 1 ] || ! grep -q "\[rule $rule\]" <<< "$output"; then
    echo "  NOT CAUGHT  $name (expected rule $rule to fail, exit was $status)"; problems=$((problems + 1))
  else
    echo "  caught      $name -> rule $rule"
  fi
}

plant "a tool file imports the pg driver"            R1 'echo "import { Client } from \"pg\";" >> src/inventory.ts'
plant "a tool file opens a transaction"             R2 'echo "export const x = \"BEGIN\";" >> src/inventory.ts'
plant "a tool file sets the tenant"                  R2 'echo "export const y = \"set_config(app.tenant_id)\";" >> src/inventory.ts'
plant "a file uses KV with a hand-made key"          R3 'echo "export const z = env.TENANT_CACHE.get(\"org:\" + id);" >> src/inventory.ts'
plant "a hand-made KV key in the settings module"    R3 'echo "await env.TENANT_CACHE.get(\"org:x:settings\");" >> src/settings.ts'
plant "a file builds a Durable Object id"            R4 'echo "env.USER_STATE.idFromName(\"x\");" >> src/inventory.ts'
plant "a tool reads a secret from env"               R5 'echo "export const s = env.CONFIRM_SECRET;" >> src/inventory.ts'
plant "a tool input takes a company ID"              R6 'sed -i "0,/inputSchema: z.object({/s//inputSchema: z.object({ orgId: z.string(),/" src/index.ts'
plant "a widget imports server code"                 R7 'f=$(find widgets -name "*.tsx" | head -1); echo "import { x } from \"../../src/db\";" >> "$f"'
plant "the server imports a test file"               R7 'echo "import { y } from \"../tests/db\";" >> src/inventory.ts'
plant "a file calls the tracing API directly"        R8 'echo "tracing.enterSpan(\"x\", () => 1);" >> src/inventory.ts'

# And the check must FAIL, not pass, when a folder is missing.
work="$tmp/missing"; mkdir -p "$work/scripts" "$work/src"; cp "$here/scripts/check-architecture.sh" "$work/scripts/"
if bash "$work/scripts/check-architecture.sh" >/dev/null 2>&1; then echo "  NOT CAUGHT  a missing widgets/ folder"; problems=$((problems + 1)); else echo "  caught      a missing widgets/ folder"; fi

# A clean copy must pass.
work="$tmp/clean"; mkdir -p "$work/scripts"; cp -r "$here/src" "$here/widgets" "$work/"; rm -rf "$work/src/generated"; cp "$here/scripts/check-architecture.sh" "$work/scripts/"
if bash "$work/scripts/check-architecture.sh" >/dev/null 2>&1; then echo "  passes      an unchanged copy"; else echo "  WRONGLY FAILS an unchanged copy"; problems=$((problems + 1)); fi

[ "$problems" -eq 0 ] && { echo "Self-test passed: the check fails when each rule is broken."; exit 0; }
echo "Self-test FAILED: $problems problem(s)." >&2; exit 1
