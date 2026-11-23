#!/bin/bash
# Entry point of the agents container (see src/runner/worker.ts).
#
# Compose starts it as root with only CAP_SETUID, CAP_SETGID and CAP_KILL so
# it can drop to two long-lived identities, neither of them shared with an
# agent:
# - the launcher, as sblaunch (10004:10004), starts every agent as agent
#   (10001:10001) without capabilities and stops it again. It keeps only those
#   three capabilities, as ambient ones, for that. Agents run under another
#   UID, so they cannot signal, trace or inspect it;
# - the worker, as sbworker (10002:10003), owns the control socket and keeps
#   no capability.
# The two talk over a private pipe inherited from this script (a coprocess),
# so agent processes never get a path to the control socket. Both run Node
# without a SIGUSR1 handler, so nothing can open an inspector in them.
set -euo pipefail

control_dir=/run/sb-worker
worker=/opt/secondbrain/runner/worker.js
launcher_caps=-all,+setuid,+setgid,+kill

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
  exec setpriv --reuid=10004 --regid=10004 --clear-groups \
    --inh-caps="$launcher_caps" --ambient-caps="$launcher_caps" \
    node --disable-sigusr1 "$worker" launch
}

# The trailing "-" closes the coprocess descriptors once they are duplicated.
exec setpriv --reuid=10002 --regid=10003 --clear-groups --inh-caps=-all \
  node --disable-sigusr1 "$worker" serve <&"${LAUNCHER[0]}"- >&"${LAUNCHER[1]}"-
