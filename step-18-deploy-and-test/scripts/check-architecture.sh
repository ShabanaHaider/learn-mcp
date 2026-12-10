#!/usr/bin/env bash
# Step 17: the ARCHITECTURE CHECK. It enforces the rules in ARCHITECTURE.md that a text search can check,
# and exits 1 (naming the rule, the file and the line) when one is broken. CI runs it on every push, and
# npm test runs it first (npm run architecture:check).
#
# Accounting picture: ARCHITECTURE.md is the chart of authorities ("only the cashier may open the till").
# This script is the auditor who walks the building and fails any door that is open to the wrong person.
#
# WHAT IT CAN CATCH: a forbidden word or import appearing in a file that is not on the rule's list.
# WHAT IT CANNOT CATCH (so reviews, tests and the cross-tenant suite still matter):
#   - the same thing written another way (a value built by joining strings, a dynamic import())
#   - a rule about meaning, e.g. "every KV key starts with the company": it checks WHERE keys are
#     used, not the text of each key (tests/tenancy/ checks the keys)
#   - code outside src/ and widgets/ (scripts and tests run on your computer, not in the Worker)
#   - a rule that is wrong: if you change ARCHITECTURE.md and this script to fit new code, nobody
#     checks you. That is why a rule and the code it governs never change in the same commit.
# It FAILS (rather than passes) when a folder is missing, a search itself breaks, or a rule searches
# for something that no longer exists anywhere (a "stale" rule would pass for the wrong reason).
set -u
set -o pipefail
cd "$(dirname "$0")/.." || { echo "architecture check: cannot enter the step folder" >&2; exit 1; }

failures=0
fail() { echo "  [rule $1] $2" >&2; failures=$((failures + 1)); }

for dir in src widgets; do
  [ -d "$dir" ] || { echo "architecture check FAILED: the folder $dir/ is missing, so nothing can be checked." >&2; exit 1; }
done

# The code a rule looks at: TypeScript and JavaScript in src/ and widgets/, not build output.
code_files() { find src widgets \( -name node_modules -o -name generated \) -prune -o -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.mjs' \) -print | sort; }

# forbid RULE "pattern" "regex of files that MAY contain it" "what to do instead" ["regex of lines to skip"]
# Fails for every line that matches the pattern in any other file. Lines that are only a comment are ignored.
forbid() {
  local rule="$1" pattern="$2" allowed="$3" advice="$4" skip="${5:-}" file hits line
  while IFS= read -r file; do
    if [[ "$file" =~ $allowed ]]; then continue; fi
    hits=$(grep -nE -- "$pattern" "$file"); status=$?
    if [ "$status" -gt 1 ]; then echo "architecture check FAILED: the search for rule $rule broke on $file" >&2; failures=$((failures + 1)); continue; fi
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      # "12:   // a comment" or "12:  * a comment" is not code
      if [[ "$line" =~ ^[0-9]+:[[:space:]]*(//|\*|/\*) ]]; then continue; fi
      if [ -n "$skip" ] && [[ "${line#*:}" =~ $skip ]]; then continue; fi
      fail "$rule" "$file:${line%%:*}: $advice"
    done <<< "$hits"
  done < <(code_files)
}

# must_contain RULE FILE "pattern": proves the rule is not vacuous (the allowed place really does the thing).
must_contain() {
  if [ ! -f "$2" ] || ! grep -qE -- "$3" "$2"; then
    fail "$1" "$2 no longer contains /$3/. The rule is stale: update ARCHITECTURE.md and this check, in separate commits."
  fi
}

# ---- R1: only the database module touches the Postgres driver -------------------------------------------------
# A "type" import (import type { Client }) is allowed anywhere: it has no runtime effect.
forbid R1 "^[[:space:]]*import[[:space:]]+(\\{|\\*|[A-Za-z_])[^;]*from[[:space:]]+[\"']pg[\"']" '^src/db\.ts$' "imports the Postgres driver. Only src/db.ts may: use forTenant() from ./db." '^[[:space:]]*import[[:space:]]+type[[:space:]]' 
forbid R1 "(require|import)\\([\"']pg[\"']\\)" '^$' "loads the Postgres driver dynamically. Use forTenant() from ./db."
must_contain R1 src/db.ts 'from "pg"'

# ---- R2: only the database module opens a transaction or sets the company --------------------------------------
forbid R2 "[\"'\`](BEGIN|START TRANSACTION)([ \"'\`;]|$)" '^src/db\.ts$' "opens a transaction. Only forTenant() in src/db.ts may."
forbid R2 "set_config|app\\.tenant_id" '^src/db\.ts$' "sets or names the tenant setting. Only src/db.ts may."
must_contain R2 src/db.ts "set_config\\('app.tenant_id'"

# ---- R3: the shared cache (KV) is used only by the tenant module and the settings module, with a key --------------
# from the tenant helper. Every call must pass a variable called key or call tenantKey() right there.
forbid R3 "TENANT_CACHE" '^src/(tenant|settings)\.ts$' "uses the TENANT_CACHE (KV) directly. Only src/tenant.ts and src/settings.ts may."
forbid R3 "TENANT_CACHE\\.(get|put|delete|list)" '^$|^src/(tenant|settings)\.ts$' "uses KV without the allowed file."
# Inside the two allowed files: the first argument must be key or tenantKey(...), never a built string.
for file in src/tenant.ts src/settings.ts; do
  [ -f "$file" ] || { fail R3 "$file is missing"; continue; }
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    if [[ "$line" =~ ^[0-9]+:[[:space:]]*(//|\*|/\*) ]]; then continue; fi
    if ! [[ "$line" =~ TENANT_CACHE\.(get|put|delete)(\<[A-Za-z]+\>)?\((key|tenantKey\() ]]; then
      fail R3 "$file:${line%%:*}: a KV call whose key does not come from tenantKey(). Build the key with tenantKey() in src/tenant.ts."
    fi
  done < <(grep -nE "TENANT_CACHE\\.(get|put|delete|list)" "$file")
done
must_contain R3 src/tenant.ts "export function tenantKey"

# ---- R4: Durable Object names are built only in the per-user state module, from the tenant helper -------------
forbid R4 "idFromName|getByName|idFromString|newUniqueId" '^src/user-state\.ts$' "builds a Durable Object id. Only src/user-state.ts may (from tenantObjectName())."
must_contain R4 src/user-state.ts "idFromName"
must_contain R4 src/tenant.ts "export function tenantObjectName"

# ---- R5: secrets are read from env only where they are used -----------------------------------------------------
# Step 18: the old exception for src/events.ts (it read BETTER_AUTH_SECRET) is gone. Event cursors now use
# EVENTS_SECRET, read only in src/events.ts, so each of the three secrets has exactly one home.
forbid R5 "env\\.(BETTER_AUTH_SECRET|CONFIRM_SECRET|DATABASE_URL)" '^src/(auth|confirm)\.ts$' "reads a secret from env. Only src/auth.ts (sign-in) and src/confirm.ts (confirmations) may."
forbid R5 "env\\.DATABASE_URL" '^$' "reads DATABASE_URL. The Worker has no connection string: it reaches Neon only through Hyperdrive."
forbid R5 "env\\.CONFIRM_SECRET" '^src/confirm\.ts$' "reads CONFIRM_SECRET. Only src/confirm.ts may."
must_contain R5 src/auth.ts "env\\.BETTER_AUTH_SECRET"
must_contain R5 src/confirm.ts "env\\.CONFIRM_SECRET"
forbid R5 "env\\.EVENTS_SECRET" '^src/events\.ts$' "reads EVENTS_SECRET. Only src/events.ts (event cursors) may."
must_contain R5 src/events.ts "env\\.EVENTS_SECRET"

# ---- R6: no tool's INPUT schema takes a company or user ID ---------------------------------------------------------
# The company and the person come only from the verified token. A field with one of these names in an input schema
# would let a model (or an attacker's text) choose them. Only the lines between "inputSchema" and the next
# "outputSchema" or "annotations" are looked at: queue messages and results may carry IDs, tools may not take them.
# (tests/contract.test.ts checks the real tools/list as well.)
for file in $(code_files | grep -E '^src/'); do
  hits=$(awk '
    /inputSchema/ { inside = 1 }
    /outputSchema|annotations:/ { inside = 0 }
    inside && /(orgId|org_id|userId|user_id|companyId|company_id|tenantId|tenant_id|accountId|account_id)[\"'"'"']?[[:space:]]*:[[:space:]]*z\./ { print NR }
  ' "$file") || { echo "architecture check FAILED: the search for rule R6 broke on $file" >&2; failures=$((failures + 1)); continue; }
  for n in $hits; do fail R6 "$file:$n: a tool's input schema takes a company or user ID. They come from the token only."; done
done
must_contain R6 src/index.ts "inputSchema"

# ---- R7: folders only import in one direction ------------------------------------------------------------------------
# widgets/ are separate bundles that run in the chat app, so they never import the server's code. The server never
# imports the widgets' source, tests, scripts or evals (it uses the built pages in src/generated, made by npm run build).
forbid R7 "from[[:space:]]+[\"'](\\.\\./)+src/" '^$' "a widget imports server code from src/. Widgets and the server share nothing but the tool results."
hits=$(grep -rnE "from[[:space:]]+[\"'](\\.\\./)+(widgets|tests|scripts|evals)/" src --include='*.ts' --include='*.js' 2>/dev/null | grep -v "^src/generated/")
if [ -n "$hits" ]; then while IFS= read -r line; do fail R7 "${line%%:*}:$(echo "$line" | cut -d: -f2): src/ imports from widgets/, tests/, scripts/ or evals/. The Worker bundle must not depend on them."; done <<< "$hits"; fi

# ---- R8: nothing but telemetry.ts talks to the tracing API ------------------------------------------------------------
forbid R8 "tracing\\.(enterSpan|startSpan|startActiveSpan|getActiveSpan)|enterSpan\\(" '^src/telemetry\.ts$' "calls the tracing API directly. Use span() from src/telemetry.ts, which keeps attributes safe."
must_contain R8 src/telemetry.ts "tracing\\.enterSpan"

echo
if [ "$failures" -gt 0 ]; then
  echo "Architecture check FAILED: $failures problem(s). See ARCHITECTURE.md for the rule behind each one." >&2
  exit 1
fi
echo "Architecture check passed: rules R1 to R8, $(code_files | wc -l | tr -d ' ') files in src/ and widgets/."
