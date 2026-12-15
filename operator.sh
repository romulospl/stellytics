#!/usr/bin/env bash
# SCF operator admin on the production server (#19, ADR 0017).
#
# Runs scripts/operator.mjs inside the running portal container, which already
# has DATABASE_URL and BETTER_AUTH_URL: no tunnel, and no secret leaves the
# server. erase-visitor runs in the rollup container, the only one that reaches
# the web events. Whoever can SSH into the server and use sudo can run it; that
# is the group that controls who is an operator.
#
#   sudo ./operator.sh invite                   # disabled in this version: refuses and sends nothing
#   sudo ./operator.sh list                     # operators and pending invites
#   sudo ./operator.sh uninvite --email <email>
#   sudo ./operator.sh promote  --email <email>
#   sudo ./operator.sh demote   --email <email>
#   sudo ./operator.sh erase-project --slug <slug> [--owner-account] [--yes]
#                                               # erases a project's data; without --yes only shows it
#   sudo ./operator.sh erase-visitor --slug <slug> [--yes]
#                                               # asks for a value (a page path, an event property) and erases the
#                                               # visits of the project that contain it; without --yes only shows them
#
# `create` also works, with the password in OPERATOR_PASSWORD (it is passed to
# the container only when set).
set -euo pipefail

if [ "$#" -eq 0 ]; then
  sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
fi

service=portal
[ "$1" = erase-visitor ] && service=rollup

# The container of whichever Compose project runs production.
mapfile -t containers < <(docker ps --filter "label=com.docker.compose.service=$service" --format '{{.Names}}')
if [ "${#containers[@]}" -ne 1 ]; then
  echo "Expected exactly one running $service container, found ${#containers[@]}: ${containers[*]:-none}." >&2
  exit 1
fi

flags=(-i)
[ -t 0 ] && [ -t 1 ] && flags+=(-t)
if [ "$service" = rollup ]; then
  shift
  exec docker exec "${flags[@]}" "${containers[0]}" /rollup -erase-visitor "$@"
fi
[ -n "${OPERATOR_PASSWORD:-}" ] && flags+=(-e OPERATOR_PASSWORD)

exec docker exec "${flags[@]}" "${containers[0]}" node scripts/operator.mjs "$@"
