#!/bin/sh
# Runs one hivemind hook script. The standalone hivemind executable
# (~/.hivemind/bin/hivemind, from https://deeplake.ai/hivemind.sh) carries its
# own Node, so hooks keep working when the assistant's PATH has no node or an
# old one. Installs made with npm have no executable and use node from PATH.
bin="${HIVEMIND_BIN:-$HOME/.hivemind/bin/hivemind}"
[ -f "$bin" ] || [ ! -f "$bin.exe" ] || bin="$bin.exe"
if [ -f "$bin" ] && [ -x "$bin" ]; then
  exec "$bin" "$@"
fi
exec node "$@"
