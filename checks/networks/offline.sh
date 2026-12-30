#!/bin/sh
# Runs a command that can reach this machine and nothing else, so that a test
# which would reach further fails.
#
#     checks/networks/offline.sh COMMAND...
#
# On Linux the command runs as the calling user in a network namespace that has
# loopback alone; that needs root, or sudo, and `ip` of iproute2. On macOS it runs in a sandbox that
# allows no connection but to this machine, and no lookup of a name by the
# system. On Linux a socket that is a file is still reached, so a service of the
# machine, such as a resolver, may look a name up. It changes nothing else: give the tests a variable with `env`, where
# some are to know.
set -eu
[ $# -gt 0 ] || { sed -n '2,/^set /s/^# \{0,1\}//p' "$0" >&2; exit 2; }
case "$(uname -s)" in
Linux)
    # shellcheck disable=SC2016 # the shell inside expands it
    enter='
        uid=$1 gid=$2 path=$3 home=$4
        shift 4
        ip link set lo up
        [ "$uid" -ne 0 ] || exec env PATH="$path" HOME="$home" "$@"
        exec setpriv --reuid="$uid" --regid="$gid" --init-groups -- \
            env PATH="$path" HOME="$home" "$@"'
    as_root='sudo --preserve-env'
    [ "$(id -u)" -ne 0 ] || as_root=
    # shellcheck disable=SC2086 # two words, or none
    exec $as_root unshare --net -- \
        sh -ec "$enter" sh "$(id -u)" "$(id -g)" "$PATH" "$HOME" "$@"
    ;;
Darwin)
    # The last rule that fits decides.
    exec sandbox-exec -p '
        (version 1)
        (allow default)
        (deny network-outbound)
        (allow network-outbound (remote ip "localhost:*"))
        (allow network-outbound (remote unix-socket))
        (deny network-outbound (literal "/private/var/run/mDNSResponder"))
        (deny mach-lookup (global-name "com.apple.dnssd.service"))' "$@"
    ;;
*)
    echo "$0 runs on Linux and macOS" >&2
    exit 2
    ;;
esac
