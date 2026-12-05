#!/bin/sh
# M11: run the offline guarantee suite with the network cut at OS level.
#   macOS: seatbelt profile (tests/offline/no-network.sb) — no DNS, no outbound TCP/UDP.
#   Linux: a new network namespace with only loopback (needs sudo).
# Loopback stays up: the suite's fake Ollama and vitest's workers use it.
set -eu
cd "$(dirname "$0")/.."
export UAS_OFFLINE_OS=1
VITEST="node_modules/.bin/vitest run tests/offline"

case "$(uname -s)" in
  Darwin)
    exec sandbox-exec -f tests/offline/no-network.sb $VITEST
    ;;
  Linux)
    # Bring loopback up as root, then drop back to this user for the tests.
    # Variables go in by hand: sudo may drop them, and then the OS probe would skip.
    exec sudo unshare --net -- sh -c "
      ip link set lo up &&
      exec setpriv --reuid=$(id -u) --regid=$(id -g) --clear-groups \\
        env PATH='$PATH' HOME='$HOME' UAS_OFFLINE_OS=1 $VITEST"
    ;;
  *)
    echo "test-offline: no OS-level network block for $(uname -s)" >&2
    exit 2
    ;;
esac
