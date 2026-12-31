#!/usr/bin/env python3
"""Checks that what the images of containers are made from is pinned.

    python3 checks/source/pinned.py

It reads every Dockerfile that git knows, and `image:`, `container:` and `docker://`
in the workflows. Each image from outside has a tag, for people, and a digest, which
decides: `rust:1.90.0@sha256:…`. Without the digest, the same commit builds from
another image tomorrow. One tag has one digest in the whole project, so an
update forgets no file. An action of someone else's in a workflow has the whole hash
of a commit. What this can't read of a workflow, such as `uses` within braces, fails.
Each path that a workflow gives to `hashFiles` is that of a file in git. For another it
gives an empty text and no error, and the cache that has it in its key never changes.

A file fetched by ADD has its checksum, there or in a RUN of the same stage that gives
its path to `sha256sum --check`. After each curl or wget in a RUN, a script in its lines
below included, comes a check of a checksum, whether the address stands there or in a
variable. It comes before the next download and before a shell or another interpreter
runs what came, and the RUN stops where it fails: with `&&`, or `;` after `set -e`.
Whether the checksum is that of the download is for a reviewer to see, and so is what
a program does that was unpacked before the check.

An official image of Rust has the release that rust-toolchain.toml names, where it
names one: with another, or with a tag that moves, rustup looks for the right one
in a container that has no network. An image for an older Rust is listed in `rust`.

An exception is in checks/source/pinned.json, with its reason:

    {"allow": {"fedora:43": "the package is tried on the newest one"},
     "rust": {"rust:1.85.0-slim": "the oldest that is supported"}}
"""

import json
import pathlib
import re
import shlex
import subprocess
import sys

IMAGE = re.compile(r"([^@\s]+):([\w][\w.-]*)@(sha256:[0-9a-f]{64})")
CHECKSUM = re.compile(r"sha256:[0-9a-f]{64}|sha384:[0-9a-f]{96}|sha512:[0-9a-f]{128}")
ORDERS = {"FROM", "ARG", "ENV", "RUN", "COPY", "ADD", "CMD", "ENTRYPOINT", "LABEL", "EXPOSE", "VOLUME",
          "USER", "WORKDIR", "ONBUILD", "STOPSIGNAL", "HEALTHCHECK", "SHELL", "MAINTAINER"}

CLIENTS = {"curl", "wget"}
SHELLS = {"sh", "bash", "dash", "ash", "zsh", "ksh"}
SUMS = {"sha256sum", "sha384sum", "sha512sum", "shasum"}
# What prints its words, and runs none of them.
PRINTS = {"echo", "printf", ":"}
INSTALLS = {"apt", "apt-get", "apk", "dnf", "microdnf", "yum", "zypper", "pacman", "dpkg", "rpm"}
# What runs or installs a file that it is given.
RUNS = re.compile("|".join(sorted(map(re.escape, SHELLS | {"dpkg", "rpm", "apt-key", ".", "source", "eval"})))
                  + r"|(python|perl|ruby|node|php)[\d.]*")
# Words before the command itself.
BEFORE = {"if", "elif", "while", "until", "then", "do", "else", "!", "{", "(", "sudo", "exec", "time", "env", "xargs", "busybox"}
OPENS, CLOSES = {"{", "if", "for", "while", "until", "case"}, {"}", "fi", "done", "esac"}


class Command:
    """One command of a script: the mark before it, which is none for the first of
    those within another command, its words without their quotes, whether it takes in
    what a command within it prints, as in `sh "$(curl …)"`, and the script it is of."""

    def __init__(self, before, words, fed=False, script=None):
        self.before, self.words, self.fed, self.script = before, words, fed, script
        first = next((word for word in words if word not in ("then", "do", "else", "!", "time")), "")
        # An arm of a `case`, whose parenthesis closes nothing: `x) curl …`.
        arm = (first == "case" or words[1:2] == [")"] and len(words) > 2) and ")" in words
        own = words[words.index(")") + 1:] if arm else words
        while own and (own[0] in BEFORE or re.match(r"\w+=|-", own[0])):
            own = own[1:]
        self.own = own
        self.name = own[0].rsplit("/", 1)[-1] if own else ""
        self.conditional = bool({"if", "elif", "while", "until"} & set(words[:2]))
        # How many groups it opens, less those that it closes.
        self.depth = ((first in OPENS) - (words[0] in CLOSES)
                      + words.count("(") - words.count(")") + arm)


def closing(text, at):
    """Returns where the parenthesis that opens at `at` closes."""
    depth, quote = 0, ""
    while at < len(text):
        c = text[at]
        if c == "\\" and quote != "'":
            at += 1
        elif quote:
            quote = "" if c == quote else quote
        elif c in "\"'":
            quote = c
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if not depth:
                return at
        at += 1
    return at


def commands(text, before=";"):
    """Returns the commands of a script in the order they run in, as far as a reader
    can tell: those within `$(…)` before the one that takes in what they print, and
    those of a `sh -c` after it."""
    found, words, word, fed, quoted, at, whole = [], [], None, False, False, 0, object()

    def end():
        nonlocal words, word, fed
        if word is not None:
            words.append(word)
        if words:
            command = Command(before, words, fed, whole)
            found.append(command)
            script = None
            if command.name in SHELLS:
                flag = next((n for n, w in enumerate(command.own) if re.fullmatch(r"-[a-z]*c", w)), None)
                script = " ".join(command.own[flag + 1:flag + 2]) if flag else None
            elif command.name == "eval":
                script = " ".join(command.own[1:])
            if script:
                found.extend(commands(script))
        words, word, fed = [], None, False

    while at < len(text):
        c, two = text[at], text[at:at + 2]
        if c == "\\":
            # Within quotes it stays before most characters.
            kept = two if quoted and two[1:] not in ('"', "\\", "$", "`") else two[1:]
            word = word if two == "\\\n" else (word or "") + kept
            at += 2
        elif two in ("$(", "<(") and (two == "$(" or not quoted) or c == "`":
            stop = closing(text, at + 1) if c != "`" else (text + "`").index("`", at + 1)
            found.extend(commands(text[at + len(two if c != "`" else c):stop], ""))
            word, fed, at = (word or "") + "$()", True, stop + 1
        elif c == '"':
            word, quoted, at = word or "", not quoted, at + 1
        elif quoted:
            word, at = (word or "") + c, at + 1
        elif c == "'":
            stop = (text + "'").index("'", at + 1)
            word, at = (word or "") + text[at + 1:stop], stop + 1
        elif c == "#" and word is None:
            at = (text + "\n").index("\n", at)
        elif c in " \t\r":
            if word is not None:
                words.append(word)
            word, at = None, at + 1
        elif c in "()<>":
            if word is not None:
                words.append(word)
            word, at = None, at + 1
            words.append(c)
            if c == ">":
                at += len(re.match(r">?[&|]?", text[at:])[0])
        elif c in ";\n|&" and two != "&>":
            end()
            before = two if two in ("&&", "||", ";;") else "|" if c == "|" else ";"
            at += 2 if two in ("&&", "||", ";;", "|&") else 1
        else:
            word, at = (word or "") + c, at + 1
    end()
    return found


def last(path):
    return re.sub(r"[?#].*", "", path).rstrip("/").rsplit("/", 1)[-1]


def written(command):
    """Returns the names of the files that a curl or wget writes, where it says them."""
    names, words = set(), command.words
    client = "wget" if "wget" in map(last, words) else "curl"
    letter, addresses = "O" if client == "wget" else "o", [last(word) for word in words if "://" in word]
    given = False
    for word, following in zip(words, words[1:] + [""]):
        option = re.fullmatch(rf"-[a-zA-Z]*?{letter}(.*)|--output(?:-document)?(?:=(.*))?", word)
        if option or word == ">":
            names.add(last((option and (option[1] or option[2])) or following))
            given = True
        elif client == "curl" and re.fullmatch(r"-[a-zA-Z]*O|--remote-name(-all)?", word):
            names.update(addresses)
    if client == "wget" and not given:
        names.update(addresses)
    return names - {"", "-", "stdout", "null"}


def fetched_by(command):
    """Whether the command fetches something with curl or wget."""
    if command.name in PRINTS | INSTALLS:
        return False
    if command.name in CLIENTS:
        return len(command.own) > 1 and not re.fullmatch(r"-V|--version|-h|--help", command.own[1])
    # Behind another command it counts where it is given an address.
    return any(word.rsplit("/", 1)[-1] in CLIENTS for word in command.words) \
        and any("://" in word or word.startswith("$") for word in command.words)


def stops(found, at, strict):
    """Whether the script ends where the check of a checksum at `at` fails."""
    own = found[at]
    if own.conditional or "!" in own.words:
        return own.conditional
    after = [command for command in found[at + 1:] if command.script is own.script]
    depth, chain = 0, False
    for place, command in enumerate(after):
        mark, first = command.before, command.words[0]
        outer, depth = depth, depth + command.depth
        # Only what stands beside the check says what follows from it, and what ends
        # the group or the arm that it is in ends with how the check ended.
        if outer:
            continue
        if depth < 0 or mark == ";;" or first in ("then", "do", "else", "elif"):
            return True
        if mark == "|" and not chain and command.name != "grep":
            return False
        if mark == "||":
            for command in after[place:]:
                outer += command.depth
                if command.name in ("exit", "false", "return", "kill"):
                    return True
                if outer <= 0:
                    return False
            return False
        if mark == ";":
            # `set -e` ignores one that fails before another `&&`.
            return strict and not chain
        chain = chain or mark == "&&"
    return True


def fetches(run, added=None, strict=False):
    """Whether a RUN fetches something without checking it: every curl or wget needs
    a check of a checksum after it, before the next one fetches and before a program
    runs what came. A path of `added` that a check is given is taken out. `strict`
    says that the shell stops at the first command that fails."""
    added = {} if added is None else added
    open_, streams, names, said, line = False, False, set(), [], []
    found = commands(run)
    for at, command in enumerate(found):
        if command.before not in ("|", ""):
            streams, line = streams and command.fed, []
        line += command.words
        if command.name in PRINTS:
            said += command.words
        if command.name == "set":
            strict = (strict or any(re.fullmatch(r"-[a-z]*e[a-z]*|errexit", word) for word in command.own)) \
                and "+e" not in command.own
        given = {last(word) for word in command.words} & names
        runs = RUNS.fullmatch(command.name)
        if open_ and ((streams and runs) or (given and (runs or command.name in given | INSTALLS))):
            return True
        if any(path in command.words and (runs or path == command.own[0]) for path in added if command.own):
            return True
        if command.name in SUMS and any(re.fullmatch(r"--check|-[a-z]*c[a-z]*", word) for word in command.own):
            if stops(found, at, strict):
                open_, names = False, set()
                paths = {path.lstrip("*") for word in line + said for path in re.split(r"\s+|\\n", word)}
                for path in [path for path in added if path in paths]:
                    del added[path]
        elif fetched_by(command):
            if open_:
                return True
            open_, streams, names = True, True, written(command)
    return open_


def dockerfile(text):
    """Returns the line and the image of each FROM, and what is wrong of itself."""
    images, fetched, loaded, stages, values, strict = [], {}, [], {"scratch"}, {}, False
    lines = text.splitlines()
    mark = next((found[1] for line in lines[:2] for found in [re.match(r"#\s*escape\s*=\s*(\S)\s*$", line, re.I)] if found), "\\")

    def valued(word):
        """The word with the values of its variables, as far as the file gives them."""
        return re.sub(r"\$(?:\{(\w+)(?::?[-+][^}]*)?\}|(\w+))",
                      lambda name: values.get(name[1] or name[2], name[0]), word.strip("\"'"))

    # A line that ends in the mark goes on, and neither comments nor empty lines between
    # end it. The last instruction is read also where it goes on to nothing.
    joined, begun, at = "", 0, 0
    lines.append("")
    while at < len(lines):
        line, number = lines[at], at + 1
        at += 1
        if at < len(lines) and (line.lstrip().startswith("#") or not line.strip()):
            continue
        begun = begun if joined else number
        joined += line.rstrip()
        if joined.endswith(mark):
            joined = joined[:-1] + " "
            if at < len(lines):
                continue
        start, inside, command, joined = begun, "", joined.strip(), ""
        command = re.sub(r"(?i)^onbuild\s+", "", command)
        if not command:
            continue
        order, rest = (command.split(None, 1) + [""])[:2]
        order = order.upper()
        if order not in ORDERS:
            loaded.append((start, f"{order} is no instruction that is known here"))
            continue
        # A script or a file that stands in the lines below.
        begins = re.compile(r"(?:^|(?<=\s))\d*<<(-?)([\"']?)([A-Za-z_]\w*)\2(?=[\s;|&)>]|$)")
        for tabs, _, end in begins.findall(rest) if order in ("RUN", "COPY", "ADD") else ():
            while at < len(lines) and (lines[at].lstrip("\t") if tabs else lines[at]) != end:
                inside += "\n" + lines[at]
                at += 1
            if at >= len(lines):
                loaded.append((start, f"the lines of <<{end} have no end"))
            at += 1
        options = []
        while rest.startswith("--"):
            option, rest = (rest.split(None, 1) + [""])[:2]
            options.append(option)
        words = rest.split()
        if rest.startswith("["):
            try:
                words = [str(word) for word in json.loads(rest)]
                rest = shlex.join(words)
            except ValueError:
                pass
        if order == "FROM" and words:
            # What an earlier stage fetched is for that stage to check.
            loaded += [(line, f"ADD fetches {path} without its checksum") for path, line in fetched.items()]
            fetched, strict = {}, False
            if words[0].lower() not in stages:
                images.append((start, words[0]))
            if len(words) == 3 and words[1].upper() == "AS":
                stages.add(words[2].lower())
        elif order in ("ARG", "ENV"):
            values.update((name, value.strip("\"'")) for name, _, value in (word.partition("=") for word in words if "=" in word))
            if order == "ENV" and len(words) > 1 and "=" not in words[0]:
                values[words[0]] = " ".join(words[1:])
        elif order == "SHELL":
            strict = any(re.fullmatch(r"-[a-z]*e[a-z]*", word) for word in words)
        elif order in ("COPY", "RUN", "ADD"):
            for option in options:
                found = re.match(r"--(?:from=|mount=\S*\bfrom=)([^,\s]+)", option)
                # A number is a stage by its place.
                if found and found[1].lower() not in stages and not found[1].isdigit():
                    images.append((start, found[1]))
        if order == "ADD":
            sums = [valued(option[11:]) for option in options if option.startswith("--checksum=")]
            for source in map(valued, words[:-1]):
                git = re.match(r"git@|git://|https?://\S+\.git(#|\?|$)", source)
                # What begins with a variable that has no value may be an address too.
                if not re.match(r"(https?|git)://|git@|\$", source) or git and re.search(r"[#=][0-9a-f]{40}$", source):
                    continue
                if not any(CHECKSUM.fullmatch(one) or git and re.fullmatch(r"[0-9a-f]{40}", one) for one in sums):
                    folder = words[-1].endswith("/")
                    fetched[words[-1] + last(source) if folder else words[-1]] = start
        elif order == "RUN":
            first = begins.sub(" ", rest).strip()
            shell = Command(";", first.split() or ["sh"])
            if inside and re.match(r"(python|perl|ruby|node|php)", shell.name):
                inside = ""
            own = strict or bool(inside) and (
                shell.name in SHELLS and any(re.fullmatch(r"-[a-z]*e[a-z]*", word) for word in shell.own)
                or bool(re.match(r"\s*#!.*\s-[a-z]*e", inside)))
            if fetches(first + inside, fetched, own):
                loaded.append((start, "RUN fetches a file without its checksum, or runs one before the check"))
    return images, loaded + [(line, f"ADD fetches {path} without its checksum")
                             for path, line in fetched.items()]


def scalar(value):
    """Returns a value of YAML that is on one line, without its quotes and its anchor."""
    value = re.sub(r"^&[\w-]+\s*", "", value.strip())
    found = re.match(r"\"([^\"]*)\"|'([^']*)'|((?:\$\{\{.*?\}\}|(?!\s#)[^\s,\]}])+)", value)
    return next(filter(None, found.groups()), "") if found and not value.startswith("#") else ""


def workflow(text):
    """Returns the line and the image of each that a workflow or an action names, and
    what is wrong of itself. A value that this reader can't see is wrong too."""
    images, wrong, path, block = [], [], [], None
    for number, line in enumerate(text.splitlines(), 1):
        rest = line.strip()
        column = len(line) - len(line.lstrip())
        # The lines of a script or another long text hold no keys.
        if not rest or rest.startswith("#") or block is not None and column > block:
            continue
        block = None
        while re.match(r"-\s+", rest):
            if re.match(r"-\s+[|>][-+\d]*\s*(#.*)?$", rest):
                block = column
            dash = re.match(r"-\s+", rest).end()
            column, rest = column + dash, rest[dash:]
        path = [(at, key) for at, key in path if at < column]
        found = re.match(r"([\"']?)([\w.$-]+)\1\s*:(?:\s+(.*))?$", rest)
        key, value = (found[2], found[3] or "") if found else ("", rest)
        if found:
            path.append((column, key))
        names = [name for _, name in path]
        job = names[:1] == ["jobs"] and (names[2:] in (["container"], ["container", "image"])
                                         or len(names) == 5 and names[2] == "services" and key == "image")
        if re.match(r"(?:[&!]\S+\s+)*[|>][-+\d]*\s*(#.*)?$", value):
            block = column
        inline = {name for name in re.findall(r"[{,\[]\s*[\"']?(uses|image|container|services)[\"']?\s*:", value)
                  } if re.match(r"(?:&\S+\s+)?[{\[]", value) else set()
        if not {"strategy", "steps", "with", "env"} & set(names) and names[:1] in ([], ["jobs"]):
            unread = inline
        else:
            unread = inline & {"uses"}
        wrong += [(number, f"`{name}` can't be read within braces: give it a line of its own") for name in sorted(unread)]
        if inline or key not in ("uses", "image", "container"):
            continue
        name = scalar(value)
        # What a step is given under that name, for a cache: a hash is no image.
        if "with" in names and re.fullmatch(r"\$\{\{\s*hashFiles\([^{}()]*\)\s*\}\}", name):
            continue
        steps = key == "uses" and names[:1] in (["jobs"], ["runs"])
        if (steps or job) and (block is not None or not name and key != "container"
                               or name.startswith("*") and not re.search(rf"\b{key}\s*:\s*&{re.escape(name[1:])}(\s|$)", text)):
            wrong.append((number, f"the value of `{key}` can't be read: write it beside its key"))
            continue
        if not name or name.startswith("*") or block is not None:
            continue
        if name.startswith("docker://"):
            images.append((number, name[9:]))
        elif key == "uses":
            if not re.match(r"\$?/|\./", name) and not re.search(r"@[0-9a-f]{40}$", name):
                wrong.append((number, f"{name} needs the whole hash of a commit"))
        # Elsewhere a name without a tag or an owner may be any other key's value, and an
        # action's own image is a Dockerfile of the project.
        elif job or re.search(r"[:/@$]", name) and names != ["runs", "image"]:
            images.append((number, name))
    return images, wrong


def unhashed(text, files):
    """Returns the line and the path of each that `hashFiles` is given and that is none
    of `files`. What an expression gives as a path is left out."""
    found = []
    for number, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith("#"):
            continue
        for call in re.finditer(r"\bhashFiles\(", line, re.I):
            inside = line[call.end():closing(line, call.end() - 1)]
            for path in re.findall(r"'([^']*)'", inside):
                if "{" not in path and not path.startswith("!") and not matches(path, files):
                    found.append((number, path))
    return found


def matches(pattern, files):
    """Whether a pattern of `hashFiles` has a file, or a folder with one."""
    signs = {"**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]"}
    words = re.split(r"(\*\*/|\*\*|\*|\?)", re.sub(r"^(\./)+", "", pattern).rstrip("/"))
    whole = "".join(signs.get(word) or re.escape(word) for word in words)
    return any(re.fullmatch(whole + "(?:/.*)?", file) for file in files)


def short(image):
    """Returns the name of an image without what Docker adds of itself."""
    return re.sub(r"^(?:(?:index\.|registry-1\.)?docker\.io/)?(?:library/)?", "", image)


def settings(path):
    """Returns the exceptions of the project, those of `allow` and of `rust`."""
    shown = "checks/source/pinned.json"
    try:
        rules = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    except ValueError as error:
        sys.exit(f"{shown} can't be read: {error}")
    if not isinstance(rules, dict) or set(rules) - {"allow", "rust"} \
            or not all(isinstance(images, dict) for images in rules.values()):
        sys.exit(f"{shown} has allow and rust, each with images and their reasons, and nothing else")
    return rules


def main():
    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], check=True,
                         capture_output=True, text=True).stdout.strip()
    root = pathlib.Path(top)
    listed = subprocess.run(["git", "-C", top, "ls-files", "-z", "--cached", "--others",
                             "--exclude-standard"], check=True, capture_output=True)
    rules = settings(root / "checks" / "source" / "pinned.json")
    allow, older = ({short(image): image for image in rules.get(name, {})} for name in ("allow", "rust"))
    toolchain = root / "rust-toolchain.toml"
    channel = re.search(r"^[^#\n]*?\bchannel\s*=\s*[\"'](\d+\.\d+\.\d+)[\"']", toolchain.read_text(encoding="utf-8"),
                        re.M) if toolchain.is_file() else None
    problems, digests, count, used = [], {}, 0, {"allow": set(), "rust": set()}
    names = sorted(filter(None, listed.stdout.decode().split("\0")))
    files = [name for name in names if (root / name).is_file()]
    for name in names:
        path, base = root / name, name.rsplit("/", 1)[-1].lower()
        if not path.is_file():
            continue
        if re.fullmatch(r"(docker|container)file(?!.*\.(dockerignore|md|py|rs|js|ts|go|sh|json)$).*|.*(\.dockerfile|containerfile)", base):
            read = dockerfile
        elif re.fullmatch(r"\.github/.*\.ya?ml|(.*/)?action\.ya?ml", name):
            read = workflow
        else:
            continue
        try:
            images, wrong = read(path.read_text(encoding="utf-8"))
        except UnicodeDecodeError:
            problems.append(f"{name} can't be read as text")
            continue
        problems += [f"{name}:{line}: {why}" for line, why in wrong]
        if read is workflow:
            problems += [f"{name}:{line}: hashFiles is given {path}, which is no file in git"
                         for line, path in unhashed((root / name).read_text(encoding="utf-8"), files)]
        for line, image in images:
            count += 1
            if short(image) in allow:
                used["allow"].add(short(image))
                continue
            pinned = IMAGE.fullmatch(image)
            if not pinned:
                problems.append(f"{name}:{line}: {image} needs a tag and a digest, "
                                "as in name:tag@sha256:…")
                continue
            tag = short(f"{pinned[1]}:{pinned[2]}")
            if tag in older:
                used["rust"].add(tag)
            elif short(pinned[1]) == "rust" and channel \
                    and not re.fullmatch(re.escape(channel[1]) + r"(-.*)?", pinned[2]):
                problems.append(f"{name}:{line}: {tag} is not the Rust {channel[1]} of rust-toolchain.toml")
            first = digests.setdefault(tag, (pinned[3], f"{name}:{line}"))
            if first[0] != pinned[3]:
                problems.append(f"{name}:{line}: {tag} has another digest than in {first[1]}")
    for kind, rule in (("allow", allow), ("rust", older)):
        for image, own in rule.items():
            why = rules[kind][own]
            if image not in used[kind]:
                problems.append(f"pinned.json allows {own} under {kind}, which nothing uses")
            if not isinstance(why, str) or not why.strip():
                problems.append(f"pinned.json allows {own} under {kind} without a reason")
    if not count:
        problems.append("no image was found")
    for problem in problems:
        print(problem, file=sys.stderr)
    if not problems:
        print(f"{count} images are pinned")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
