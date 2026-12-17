#!/bin/sh
# Runs a command as the calling user in a network namespace of its own,
# which has loopback and nothing else, so a test that would reach past the
# machine fails instead. Linux only; it needs sudo for the namespace.
#
#     ci/offline.sh npm test
set -eu
exec sudo --preserve-env unshare --net -- sh -c '
  uid=$1 gid=$2 path=$3 home=$4
  shift 4
  ip link set lo up
  exec setpriv --reuid="$uid" --regid="$gid" --init-groups -- env PATH="$path" HOME="$home" "$@"
' sh "$(id -u)" "$(id -g)" "$PATH" "$HOME" "$@"
