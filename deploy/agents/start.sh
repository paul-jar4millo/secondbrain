#!/bin/bash
# Entry point of the agents container (see src/runner/worker.ts).
#
# Compose starts it as root with only CAP_SETUID and CAP_SETGID so it can drop
# to two unprivileged identities, neither of which keeps any capability:
# - the launcher, as agent (10001:10001), starts every agent process;
# - the worker, as sbworker (10002:10003), owns the control socket.
# The two talk over a private pipe inherited from this script (a coprocess),
# so agent processes never get a path to the control socket.
set -euo pipefail

control_dir=/run/sb-worker
worker=/opt/secondbrain/runner/worker.js

if [ "$(id -u)" -ne 0 ]; then
  echo "sb-agents-start must start as root (compose user 0:0) to drop to its two identities" >&2
  exit 1
fi

found="$(stat -c '%u:%g %a' "$control_dir")"
if [ "$found" != "10002:10003 750" ]; then
  echo "$control_dir must be 10002:10003 with mode 750, found $found. Remove the agent-control volume so the image recreates it." >&2
  exit 1
fi

coproc LAUNCHER {
  exec setpriv --reuid=10001 --regid=10001 --clear-groups --inh-caps=-all \
    node "$worker" launch
}

exec setpriv --reuid=10002 --regid=10003 --clear-groups --inh-caps=-all \
  node "$worker" serve <&"${LAUNCHER[0]}" >&"${LAUNCHER[1]}"
