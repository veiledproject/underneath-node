#!/usr/bin/env bash
# Writes down where processes are stuck: for each of the given name that has
# run for the given seconds, once, what its threads were doing. A test whose
# own thread is stuck can't say so itself.
#
#     checks/host/stuck.sh NAME SECONDS FILE &
#
# Give more seconds than any test takes. It runs until it is stopped, and for
# three hours at most, so a step of CI can start it for those after it. On macOS it
# takes the stacks with `sample`; on Linux it says what each thread waits for in
# the system.
#
# NAME is that of the program's file, such as `node` or `python3.14`. On Linux it
# is also what the process calls itself, or was called by, such as `python3`. Where
# no process had the name, the file says so at the end.
set -u
if [ $# -ne 3 ] || ! [ "$2" -gt 0 ] 2>/dev/null; then
    sed -n '2,/^set /s/^# \{0,1\}//p' "$0" >&2
    exit 2
fi
name=$1 limit=$2 out=$3
every=$((limit > 20 ? 5 : 1))
# A folder in place of a map, which the bash of macOS does not have.
seen=$(mktemp -d)
end() {
    [ -e "$seen/any" ] || echo "=== no process was named $name" >>"$out"
    rm -rf "${seen:?}"
}
trap end EXIT
trap 'exit' INT TERM
: >"$out"

# The processes of that name. A Linux of a container has no `pgrep`, and programs
# such as Node.js give their first thread another name there.
named() {
    if [ "$(uname -s)" = Darwin ]; then
        pgrep -x "$name"
        return
    fi
    for process in /proc/[0-9]*; do
        file=$(readlink "$process/exe" 2>/dev/null)
        file=${file% (deleted)}
        IFS= read -r -d '' called 2>/dev/null <"$process/cmdline" || called=
        IFS= read -r comm 2>/dev/null <"$process/comm" || comm=
        # The system cuts what a process calls itself after 15 characters.
        if [ "${file##*/}" = "$name" ] || [ "${called##*/}" = "$name" ] ||
            [ "$comm" = "${name:0:15}" ]; then
            echo "${process##*/}"
        fi
    done
}

command_of() {
    if [ -r "/proc/$1/cmdline" ]; then
        tr '\0' ' ' <"/proc/$1/cmdline"
    else
        ps -o command= -p "$1"
    fi
}

threads() {
    if [ "$(uname -s)" = Darwin ]; then
        /usr/bin/sample "$1" 1 -mayDie 2>&1 |
            sed -n '/^Call graph:/,/^Total number in stack/p' | head -200
        return
    fi
    for task in "/proc/$1/task/"*; do
        printf '%s %s: ' "${task##*/}" "$(cat "$task/comm" 2>&1)"
        sed -n 's/^State:[[:space:]]*//p' "$task/status" 2>&1 | tr '\n' ' '
        printf 'in %s, call %s\n' "$(cat "$task/wchan" 2>/dev/null)" \
            "$(cut -d ' ' -f 1 "$task/syscall" 2>/dev/null)"
    done | head -200
}

while [ "$SECONDS" -lt 10800 ]; do
    for pid in $(named || true); do
        : >"$seen/any"
        if [ ! -e "$seen/$pid" ]; then
            echo "$SECONDS" >"$seen/$pid"
        elif [ ! -e "$seen/$pid.done" ] &&
            [ $((SECONDS - $(cat "$seen/$pid"))) -ge "$limit" ]; then
            : >"$seen/$pid.done"
            {
                echo "=== $(date -u +%H:%M:%S) process $pid:" \
                    "$(command_of "$pid" | cut -c 1-300)"
                threads "$pid"
            } >>"$out"
        fi
    done
    sleep "$every"
done
