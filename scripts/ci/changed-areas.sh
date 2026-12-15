#!/usr/bin/env bash
# Decides which heavy CI jobs (.github/workflows/ci.yml) a change needs.
#
# Usage: scripts/ci/changed-areas.sh [base-commit]
# Compares HEAD with the base and prints, in the GITHUB_OUTPUT format:
#   code        something other than documentation changed
#   migration   an input of infra/compose/test/data-migration-test.sh changed
#   monitoring  an input of infra/monitoring/test/monitoring-test.sh changed
# When in doubt (no base, unknown base, a change to the CI itself), everything
# is true: a job runs for nothing rather than being skipped by mistake.
set -euo pipefail

base="${1:-}"
all() { printf 'code=true\nmigration=true\nmonitoring=true\n'; exit 0; }

[ -n "$base" ] || all
# --no-renames: a file moved into docs/ must still show the path it left.
files=$(git diff --name-only --no-renames "$base" HEAD) || all

touches() { grep -qE "$1" <<<"$files"; }
flag() { if "${@:2}"; then echo "$1=true"; else echo "$1=false"; fi; }
not_only_docs() { grep -qvE '^docs/|\.md$|^$' <<<"$files"; }

if touches '^\.github/workflows/ci\.yml$|^scripts/ci/'; then all; fi
flag code not_only_docs
# The lockfile is here because operator.mjs (bundled with better-auth and
# postgres) only runs end to end in the migration test.
flag migration touches '^infra/(compose|scripts)/|^apps/portal/(drizzle|scripts|src/lib/db)/|^apps/portal/Dockerfile$|^pnpm-lock\.yaml$'
flag monitoring touches '^infra/monitoring/'
