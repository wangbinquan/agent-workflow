#!/bin/sh
# Stands in front of a model runtime installed on this machine while backend tests run (tests/helpers/modelRuntimesOff.ts).
# Its version may be asked. Anything else would start a session under the account of whoever runs the tests.
name=$1
shift
if [ "$1" = "--version" ]; then
  here=$(cd "$(dirname "$0")" && pwd)
  IFS=:
  for dir in $PATH; do
    if [ "$dir" != "$here" ] && [ -x "$dir/$name" ]; then
      exec "$dir/$name" --version
    fi
  done
fi
echo "$name: refused; a backend test tried to start the model runtime installed on this machine" >&2
exit 97
