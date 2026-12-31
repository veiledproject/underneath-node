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
Every way through the script is followed, by the rules of the shell, where each command may
fail or not, and a script that can't be followed fails.
Whether the checksum is that of the download is for a reviewer to see, and so is what
a program does that was unpacked before the check.

An official image of Rust has the release that rust-toolchain.toml names, where it
names one: with another, or with a tag that moves, rustup looks for the right one
in a container that has no network. An image for an older Rust is listed in `rust`.

An exception is in checks/source/pinned.json, with its reason, and so is each file of
code that names images, under `code`. Each text in it that is an image with a tag or a
digest, such as "debian:13", is held to the same, and a file without any fails:

    {"allow": {"fedora:43": "the package is tried on the newest one"},
     "rust": {"rust:1.85.0-slim": "the oldest that is supported"},
     "code": ["scripts/images.py"]}
"""

import ast
import collections
import json
import pathlib
import re
import shlex
import subprocess
import sys

IMAGE = re.compile(r"([^@\s]+):([\w][\w.-]*)@(sha256:[0-9a-f]{64})")
# A text in code that names an image: a name with a dot before its tag is a host with a port.
NAMED = re.compile(r"(?!localhost:\d+$)(?=[^:@]*[a-z])(?:[a-z0-9-]+(?:[._][a-z0-9-]+)*(?::\d+)?/)?[a-z0-9]+(?:[._-]+[a-z0-9]+)*"
                   r"(?:/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*(?::\w[\w.-]*(?:@sha256:\w+)?|@sha256:\w+)")
# The strings of Rust, behind its comments and its characters, which may hold a quote.
RUST = re.compile(r"""//[^\n]*|/\*.*?\*/|'(?:\\.[^']*|[^'\\])'|r(#*)"(?P<raw>.*?)"\1|"(?P<text>(?:\\.|[^"\\])*)\"""", re.S)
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
# What runs the command behind it: the options that take a value, and how many words
# of its own stand before that command.
WRAPS = {"sudo": ("ugpCrtTDRh", 0), "doas": ("uC", 0), "exec": ("a", 0), "time": ("", 0), "env": ("uC", 0),
         "xargs": ("nIPLsdaE", 0), "busybox": ("", 0), "nohup": ("", 0), "command": ("", 0), "nice": ("n", 0),
         "ionice": ("cn", 0), "stdbuf": ("ioe", 0), "setsid": ("", 0), "tini": ("", 0), "timeout": ("sk", 1),
         "gosu": ("", 1), "su-exec": ("", 1), "chroot": ("", 1), "flock": ("wE", 1), "runuser": ("ugG", 0)}
VALUED = {"--user", "--group", "--signal", "--kill-after", "--max-args", "--max-procs", "--max-lines", "--delimiter",
          "--arg-file", "--adjustment", "--unset", "--chdir", "--timeout"}
# What only tidies up or tells, and is taken to succeed behind a check that failed.
TIDIES = {"rm", "cat", "ls", "sleep"}


def unwrapped(own):
    """Returns the words of a command from its own name on."""
    while own:
        name = own[0].rsplit("/", 1)[-1]
        if re.match(r"\w+\+?=", own[0]):
            own = own[1:]
        elif name in WRAPS and not (name == "runuser" and not {"-u", "--user"} & set(own)):
            letters, places = WRAPS[name]
            own = own[1:]
            while own and (own[0].startswith("-") or re.match(r"\w+=", own[0]) or places):
                if not own[0].startswith("-"):
                    places -= not re.match(r"\w+=", own[0])
                elif own[0] == "--":
                    own = own[1 + places:]
                    break
                elif own[0] in VALUED or not own[0].startswith("--") and own[0][-1:] in letters and own[0][-1:]:
                    own = own[1:]
                own = own[1:]
        else:
            return own
    return own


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


def last(path):
    return re.sub(r"[?#].*", "", path).rstrip("/").rsplit("/", 1)[-1]


def written(command):
    """Returns the paths of the files that a curl or wget writes, where it says them."""
    names, words = set(), command.words
    client = "wget" if "wget" in map(last, words) else "curl"
    letter, addresses = "O" if client == "wget" else "o", [word for word in words if "://" in word]
    given = False
    for word, following in zip(words, words[1:] + [""]):
        option = re.fullmatch(rf"-[a-zA-Z]*?{letter}(.*)|--output(?:-document)?(?:=(.*))?", word)
        if option or word == ">":
            names.add((option and (option[1] or option[2])) or following)
            given = True
        elif client == "curl" and re.fullmatch(r"-[a-zA-Z]*O|--remote-name(-all)?", word):
            names.update(addresses)
    if client == "wget" and not given:
        names.update(addresses)
    return {name for name in names if last(name) not in ("", "-", "stdout", "null")}


def fetched_by(command):
    """Whether the command fetches something with curl or wget."""
    own = unwrapped(command.argv)
    name = own[0].rsplit("/", 1)[-1] if own else ""
    # What git fetches has the hash of a commit, if any, and an address may end in a client's name.
    if name in PRINTS | INSTALLS | {"git"}:
        return False
    if name in CLIENTS:
        return len(own) > 1 and not re.fullmatch(r"-V|--version|-h|--help", own[1])
    # Behind another command it counts where it is given an address.
    first = next((at for at, word in enumerate(own) if "://" not in word and word.rsplit("/", 1)[-1] in CLIENTS), len(own))
    return any("://" in word or word.startswith("$") for word in own[first + 1:])


OPENS = {"{", "if", "for", "select", "while", "until", "case", "function"}
CLOSES = {"}", "fi", "done", "esac", "then", "elif", "else", "do"}


class Unsettled(Exception):
    """A script in a form that this reader can't follow, which fails."""


class Unchecked(Exception):
    """A download that is used, or that the RUN ends well with, before its check."""


# --- A script, as a shell reads it ---

class Word:
    """A word of a script without its quotes, and the scripts within it, as in `$(…)`."""

    def __init__(self, text, plain, scripts):
        self.text, self.plain, self.scripts = text, plain, scripts


class Node:
    """A part of a script. `kind` is one of:

    "simple"    a command: `argv` without what goes to and comes from files, `words` with it
    "pipe"      the commands of `parts`, and whether `!` turns the result round, in `turned`
    "chain"     the pipes of `parts`, each with the `&&` or `||` before it in `marks`
    "list"      the chains of `parts`, and in `marks` whether each runs beside the rest
    "group", "subshell"    `parts` is one list
    "choice"    `parts` has a condition and a list by turns, and a list for `else` or None
    "loop"      `parts` has a condition or None, and a list. `word` is what begins it, and
                `sets` the variables that each round gives a value
    "case"      `parts` has a list for each arm, and `whole` says whether one takes the rest
    "function"  `parts` is its body, and `word` its name
    """

    def __init__(self, kind, parts=(), **more):
        self.kind, self.parts, self.scripts, self.below = kind, list(parts), [], ""
        self.marks, self.turned, self.whole, self.word = [], False, False, ""
        self.argv, self.words, self.sets = [], [], set()
        self.__dict__.update(more)


class Reader:
    """Reads a script into its parts."""

    def __init__(self, text):
        self.all, self.at = tokens(text), 0

    def sign(self):
        """Returns the sign that is next, or None before a word."""
        value = self.all[self.at]
        return value if isinstance(value, str) else None

    def key(self):
        """Returns the word that is next, where it may be one of the shell's own."""
        value = self.all[self.at]
        return value.text if isinstance(value, Word) and value.plain else None

    def take(self, wanted):
        if wanted not in (self.sign(), self.key()):
            raise Unsettled(f"`{wanted}` is missing")
        self.at += 1

    def lines(self):
        while self.sign() == "\n":
            self.at += 1

    def list(self, ends=()):
        """Reads up to one of the words or signs `ends`, or to the end of the script."""
        found = Node("list")
        while True:
            while self.sign() in ("\n", ";"):
                self.at += 1
            if self.sign() == "" or self.sign() in ends or self.key() in ends:
                break
            found.parts.append(self.chain())
            found.marks.append(self.sign() == "&")
            if self.sign() in ("&", ";", "\n"):
                self.at += 1
            elif not (self.sign() == "" or self.sign() in ends):
                raise Unsettled("a command that does not end")
        if ends and self.sign() == "":
            raise Unsettled(f"`{ends[0]}` is missing")
        return found

    def chain(self):
        found = Node("chain", [self.pipe()], marks=[""])
        while self.sign() in ("&&", "||"):
            found.marks.append(self.sign())
            self.at += 1
            self.lines()
            found.parts.append(self.pipe())
        return found

    def pipe(self):
        found = Node("pipe")
        while self.key() in ("!", "time"):
            found.turned ^= self.key() == "!"
            self.at += 1
        found.parts.append(self.command())
        while self.sign() == "|":
            self.at += 1
            self.lines()
            found.parts.append(self.command())
        return found

    def command(self):
        key, sign = self.key(), self.sign()
        if sign == "(":
            self.at += 1
            found = Node("subshell", [self.list((")",))])
            self.take(")")
        elif key in OPENS:
            self.at += 1
            found = getattr(self, {"{": "group", "select": "for_", "for": "for_", "while": "loop", "until": "loop",
                                   "if": "choice", "case": "case", "function": "function"}[key])(key)
        elif key in CLOSES or sign is not None and sign not in ("<", ">", "<<"):
            raise Unsettled(f"`{key or sign}` where a command begins")
        else:
            return self.simple()
        # What such a part writes to, or is given.
        given = Node("simple")
        while self.sign() in ("<", ">", "<<"):
            self.file(given)
        found.words, found.scripts = given.words, given.scripts
        return found

    def file(self, node):
        """Reads where a command writes to or reads from."""
        sign = self.sign()
        self.at += 1
        word = self.all[self.at]
        if not isinstance(word, Word):
            raise Unsettled(f"`{sign}` without a name")
        self.at += 1
        if sign == "<<":
            node.below += word.text
        else:
            node.words += [sign, word.text]
        node.scripts += word.scripts

    def simple(self):
        found = Node("simple")
        while True:
            if self.sign() in ("<", ">", "<<"):
                self.file(found)
            elif self.sign() == "(" and found.argv and re.fullmatch(r"\w+\+?=", found.argv[-1]):
                # A list: `A=(a b)`.
                while self.sign() != ")":
                    if self.sign() == "":
                        raise Unsettled("a list that does not end")
                    found.scripts += [] if self.sign() is not None else self.all[self.at].scripts
                    self.at += 1
                self.at += 1
            elif self.sign() == "(" and len(found.argv) == 1:
                self.at += 1
                self.take(")")
                self.lines()
                return Node("function", [self.command()], word=found.argv[0])
            elif self.sign() is not None:
                break
            else:
                word = self.all[self.at]
                self.at += 1
                found.argv.append(word.text)
                found.words.append(word.text)
                found.scripts += word.scripts
                if found.argv == ["[["]:
                    # Its signs are its own.
                    while self.key() != "]]":
                        if self.sign() == "":
                            raise Unsettled("`]]` is missing")
                        self.at += 1
        if not found.words and not found.below:
            raise Unsettled("a command is missing")
        return found

    def group(self, _):
        found = Node("group", [self.list(("}",))])
        self.take("}")
        return found

    def function(self, _):
        name = self.key()
        self.at += 1
        if self.sign() == "(":
            self.at += 1
            self.take(")")
        self.lines()
        return Node("function", [self.command()], word=name)

    def body(self):
        self.take("do")
        found = self.list(("done",))
        self.take("done")
        return found

    def loop(self, word):
        return Node("loop", [self.list(("do",)), self.body()], word=word)

    def for_(self, _):
        # Whether it runs at all is known where its words are written out.
        words = []
        while self.sign() is None and self.key() != "do":
            words.append(self.all[self.at])
            self.at += 1
        while self.sign() in (";", "\n"):
            self.at += 1
        some = [word.text for word in words[1:2]] == ["in"] and any(
            word.text and not word.text.startswith("$") for word in words[2:])
        found = Node("loop", [None, self.body()], word="for", whole=some)
        found.scripts = [script for word in words for script in word.scripts]
        texts = [word.text for word in words]
        found.sets = assigned(texts) | set(texts[:1] if re.fullmatch(r"\w+", texts[0] if texts else "") else ())
        return found

    def choice(self, _):
        found = Node("choice", [self.list(("then",))])
        self.take("then")
        while True:
            found.parts.append(self.list(("elif", "else", "fi")))
            key = self.key()
            self.at += 1
            if key == "elif":
                found.parts.append(self.list(("then",)))
                self.take("then")
                continue
            found.parts.append(self.list(("fi",)) if key == "else" else None)
            if key == "else":
                self.take("fi")
            return found

    def case(self, _):
        found = Node("case")
        if self.sign() is not None:
            raise Unsettled("`case` of nothing")
        found.scripts += self.all[self.at].scripts
        self.at += 1
        self.lines()
        self.take("in")
        while True:
            self.lines()
            if self.key() == "esac":
                self.at += 1
                return found
            names = []
            while self.sign() in (None, "(", "|"):
                names += [self.all[self.at].text] if self.sign() is None else []
                self.at += 1
            self.take(")")
            found.whole |= "*" in names
            found.parts.append(self.list((";;", "esac")))
            if self.sign() == ";;":
                self.at += 1


def enclosed(text, at, opens, closes):
    """Returns where what opens at `at` closes, past the quotes within it."""
    depth, quote = 0, ""
    while at < len(text):
        c = text[at]
        if c == "\\" and quote != "'":
            at += 1
        elif quote:
            quote = "" if c == quote else quote
        elif c in "\"'":
            quote = c
        elif c == opens:
            depth += 1
        elif c == closes:
            depth -= 1
            if not depth:
                return at
        at += 1
    raise Unsettled(f"a `{opens}` that does not close")


def tokens(text):
    """Returns the words and the signs of a script. A sign is a text, `\\n` for the end of a
    line and an empty one for that of the script. What stands in the lines below for a
    command is the word behind `<<`."""
    found, at, waiting = [], 0, []
    word, plain, scripts = None, True, []

    def end():
        nonlocal word, plain, scripts
        if word is not None:
            found.append(Word(word, plain, scripts))
        word, plain, scripts = None, True, []

    def inner(at):
        """Reads what begins with `$` or a backquote at `at`: its text, its scripts and its end."""
        if text.startswith("$((", at):
            stop = enclosed(text, at + 1, "(", ")")
            if text[stop - 1] == ")":
                return text[at:stop + 1], [], stop + 1
        if text.startswith("$(", at):
            stop = first = enclosed(text, at + 1, "(", ")")
            # The parenthesis behind an arm of a `case` closes nothing.
            while "case" in text[at:first]:
                try:
                    Reader(text[at + 2:stop]).list()
                    break
                except Unsettled:
                    stop = text.find(")", stop + 1)
                    if stop < 0:
                        raise
            return "$()", [text[at + 2:stop]], stop + 1
        if text.startswith("${", at):
            stop = enclosed(text, at + 1, "{", "}")
            held, place = [], at + 2
            while (place := min((n for n in (text.find("$(", place, stop), text.find("`", place, stop)) if n >= 0), default=-1)) >= 0:
                _, more, place = inner(place)
                held += more
            return text[at:stop + 1], held, stop + 1
        if text[at] == "`":
            stop = re.compile(r"(?:\\.|[^`\\])*", re.S).match(text, at + 1).end()
            if stop >= len(text):
                raise Unsettled("a backquote that does not close")
            return "$()", [re.sub(r"\\([`\\$])", r"\1", text[at + 1:stop])], stop + 1
        return "$", [], at + 1

    while at < len(text):
        c, two = text[at], text[at:at + 2]
        if two == "\\\n":
            at += 2
        elif c == "\\":
            word, plain, at = (word or "") + two[1:], False, at + 2
        elif c == "'" or two == "$'":
            stop = re.compile(r"[^']*" if c == "'" else r"(?:\\.|[^'\\])*", re.S).match(text, at + len(c if c == "'" else two)).end()
            if stop >= len(text):
                raise Unsettled("a quote that does not close")
            word, plain, at = (word or "") + text[at + (1 if c == "'" else 2):stop], False, stop + 1
        elif c == '"' or two == '$"':
            word, plain, at = word or "", False, at + (1 if c == '"' else 2)
            while text[at:at + 1] != '"':
                if at >= len(text):
                    raise Unsettled("a quote that does not close")
                if text[at] == "\\":
                    # It stays before most characters.
                    one = text[at + 1:at + 2]
                    word, at = word + ("" if one == "\n" else one if one in '"\\$`' else "\\" + one), at + 2
                elif text[at] in "$`":
                    more, held, at = inner(at)
                    word, scripts = word + more, scripts + held
                else:
                    word, at = word + text[at], at + 1
            at += 1
        elif c in "$`":
            more, held, at = inner(at)
            word, scripts, plain = (word or "") + more, scripts + held, False
        elif two in ("<(", ">("):
            stop = enclosed(text, at + 1, "(", ")")
            word, scripts, plain, at = (word or "") + "$()", [*scripts, text[at + 2:stop]], False, stop + 1
        elif c == "#" and word is None:
            at = (text + "\n").index("\n", at)
        elif c in " \t\r":
            end()
            at += 1
        elif two == "((" and word is None and text[enclosed(text, at, "(", ")") - 1] == ")":
            stop = enclosed(text, at, "(", ")") + 1
            found.append(Word(text[at:stop], False, []))
            at = stop
        elif c in "<>" or two == "&>":
            # The number of what is sent elsewhere is no word.
            word = None if word is not None and plain and word.isdigit() else word
            end()
            if text.startswith("<<", at) and not text.startswith("<<<", at):
                mark = re.compile(r"<<(-?)[ \t]*(?:([\"'])(.*?)\2|\\?([\w.-]+))").match(text, at)
                if not mark:
                    raise Unsettled("`<<` without a word that ends it")
                found += ["<<", None]
                waiting.append((len(found) - 1, bool(mark[1]), mark[3] if mark[2] else mark[4]))
                at = mark.end()
            else:
                sign = re.compile(r"&>>?|<<<|<>|[<>]&|>>|>\||[<>]").match(text, at)
                found.append(">" if ">" in sign[0] else "<")
                at = sign.end()
        elif c == "\n":
            end()
            found.append(c)
            at += 1
            for place, tabs, last_ in waiting:
                lines = []
                while True:
                    if at >= len(text):
                        raise Unsettled(f"the lines of <<{last_} have no end")
                    line, _, _ = text[at:].partition("\n")
                    at += len(line) + 1
                    if (line.lstrip("\t") if tabs else line) == last_:
                        break
                    lines.append(line)
                found[place] = Word("\n".join(lines), False, [])
            waiting = []
        elif c in ";|&()":
            end()
            sign = two if two in ("&&", "||", ";;", "|&", ";&") else c
            if sign == ";&" or text.startswith(";;&", at):
                raise Unsettled("an arm of `case` that goes on to the next")
            found.append("|" if sign == "|&" else sign)
            at += len(sign)
        else:
            word, at = (word or "") + c, at + 1
    end()
    if waiting:
        raise Unsettled("the lines of a `<<` are missing")
    return [*found, ""]


# --- What becomes of a script ---

# What gives variables a value, by their names behind it.
READS = {"read", "mapfile", "readarray", "getopts", "unset", "local", "declare", "typeset", "export", "readonly"}

# Where a script stands: the download that has no check yet, by its command, the names of its
# files and their paths, the paths of ADD that have none, whether the shell stops at a command that
# fails and whether a pipe fails with any part of it, the result of the last command, and
# whether a check has failed since.
State = collections.namedtuple("State", "open added strict piped last failed")


def switches(words, strict, piped):
    """Returns the two settings of a shell after the options in `words`, and the words behind
    them, with whether `-c` was one."""
    script, at = False, 0
    while at < len(words) and re.match(r"[-+][a-zA-Z-]", words[at]):
        word, on = words[at], words[at][0] == "-"
        at += 1
        if word == "--":
            break
        if word.startswith("--"):
            at += word in ("--rcfile", "--init-file")
            continue
        strict = on if "e" in word else strict
        script |= "c" in word
        if "o" in word.lower():
            name = words[at] if at < len(words) else ""
            at += 1
            strict, piped = on if name == "errexit" else strict, on if name == "pipefail" else piped
    return strict, piped, words[at:], script


def assigned(words):
    """Returns the names of the variables that a command gives a value."""
    found = {match[1] for word in words if (match := re.match(r"(\w+)(?:\[.*?\])?\+?=", word))}
    for word in words:
        if "((" in word:
            found |= {one or other for one, other in re.findall(r"(\w+)\s*(?:\+\+|--|(?:[-+*/%&|^]|<<|>>)?=(?!=))|(?:\+\+|--)(\w+)", word)}
    if words and words[0] in READS:
        found |= {word for word in words[1:] if re.fullmatch(r"[a-zA-Z_]\w*", word)}
    return found


def any_of(names):
    """Returns the expression for one of the names, which nothing matches where there are none."""
    return rf"(?:{'|'.join(sorted(map(re.escape, names)))})\b" if names else r"(?!)"


def changed(state, names):
    """Returns the state behind a change of the variables `names`, given as an expression. The
    same command then fetches another file, which can't take the place of the one before."""
    if state.open and any(re.search(rf"\$(?:\{{[#!]?)?(?:{names})", word) for word in (*(state.open[0] or ()), *state.open[2])):
        return state._replace(open=(None, state.open[1], frozenset()))
    return state


def is_check(own):
    """Whether a command compares files with their checksums."""
    return bool(own) and base(own[0]) in SUMS and any(re.fullmatch(r"--check(=.*)?|-[a-z]*c[a-z]*", word) for word in own)


def base(path):
    return path.rsplit("/", 1)[-1]


class Follower:
    """Follows a script on every way that it can take, where each command but a few may
    fail or not. What it does with a download before the check has passed, and an end that
    is well without one, raises `Unchecked`."""

    def __init__(self):
        self.functions, self.called, self.reached, self.trees = {}, [], set(), {}
        # The ways on that are known already, since many lead to the same place.
        self.known = {}
        # How many loops there are around the command.
        self.loops = 0
        # Every word that was printed so far, which may be the list of a check.
        self.said = []

    def tree(self, text):
        """Returns what a script is made of. One text has one tree, by which its downloads are known."""
        if text not in self.trees:
            self.trees[text] = Reader(text).list()
            self.note(self.trees[text])
        return self.trees[text]

    def note(self, node):
        """Notes the functions of a script, which may be called before the reader sees them."""
        if node.kind == "function":
            self.functions.setdefault(node.word, []).append(node)
        for part in node.parts:
            if part is not None:
                self.note(part)

    def script(self, node):
        """Returns the script that a command runs, whether it is one of a new shell, and the settings of that."""
        own = unwrapped(node.argv)
        name = base(own[0]) if own else ""
        if name == "eval":
            return " ".join(own[1:]), False, (False, False)
        if name in SHELLS:
            strict, piped, rest, given = switches(own[1:], False, False)
            if given:
                return rest[0] if rest else None, True, (strict, piped)
            return (node.below or None) if not rest or rest == ["-"] else None, True, (strict, piped)
        if name in ("su", "runuser"):
            for at, word in enumerate(own):
                if word in ("-c", "--command"):
                    return " ".join(own[at + 1:at + 2]), True, (False, False)
                if word.startswith("--command="):
                    return word[10:], True, (False, False)
        return None, False, (False, False)

    def downloads(self, node, seen=()):
        """Whether something within `node` fetches."""
        if node is None or node.kind == "function":
            return False
        if node.kind == "simple":
            own, script = unwrapped(node.argv), self.script(node)[0]
            if fetched_by(node) or script and self.downloads(self.tree(script), seen):
                return True
            name = own[0] if own else ""
            if name not in seen and any(self.downloads(one.parts[0], (*seen, name)) for one in self.functions.get(name, ())):
                return True
        return any(self.downloads(self.tree(text), seen) for text in node.scripts) or any(
            self.downloads(part, seen) for part in node.parts)

    # Each of these returns the ways on: what ends there, "" where the script goes on, and
    # the state. `free` says that `set -e` does nothing, as for all within a condition.

    def run(self, node, state, free=False, fed=False):
        """Follows one part of a script. `fed` says that a download flows into it."""
        key = id(node), state, free, fed, self.loops, tuple(self.called)
        if key in self.known:
            return self.known[key]
        states = {state}
        if node.kind != "simple":
            for text in node.scripts:
                states = self.within(text, states, free)
        found = set()
        for one in states:
            found |= getattr(self, node.kind)(node, one, free, fed)
        if len(found) > 5000:
            raise Unsettled("a script with too many ways through it")
        self.known[key] = found
        return found

    def within(self, text, states, free):
        """Follows a script in `$(…)`, which stops at nothing of its own, since not every shell
        hands `set -e` on to it."""
        return {self.back(one, state) for state in states
                for _, one in self.run(self.tree(text), state._replace(strict=False), free)}

    @staticmethod
    def back(one, state):
        """Returns the state behind a shell within, whose settings end with it."""
        return one._replace(strict=state.strict, piped=state.piped)

    @staticmethod
    def stops(states, free):
        """Returns the ways on behind a command, which ends a strict shell where it fails."""
        return {("exit" if one.last and one.strict and not free else "", one) for one in states}

    def list(self, node, state, free, fed):
        ways = {("", state if node.parts else state._replace(last=0))}
        for part, beside in zip(node.parts, node.marks):
            ways = {way for end, one in ways for way in (
                {(end, one)} if end else self.beside(part, one, fed) if beside else self.run(part, one, free, fed))}
        return ways

    def beside(self, part, state, fed):
        """Follows `command &`, whose result nobody asks for."""
        return {("", self.back(one, state)._replace(last=0)) for _, one in self.run(part, state, False, fed)}

    def chain(self, node, state, free, fed):
        ways = {("", state)}
        for at, (part, mark) in enumerate(zip(node.parts, node.marks)):
            after = set()
            for end, one in ways:
                if end or mark == "&&" and one.last or mark == "||" and not one.last:
                    after.add((end, one))
                else:
                    after |= self.run(part, one, free or at + 1 < len(node.parts), fed)
            ways = after
        return ways

    def pipe(self, node, state, free, fed):
        if len(node.parts) == 1:
            ways = self.run(node.parts[0], state, free or node.turned, fed)
        else:
            names = [base(own[0]) if (own := unwrapped(part.argv)) else "" for part in node.parts]
            line = [word for part in node.parts for word in part.words]
            # Each part is in a shell of its own.
            states = {(0, state)}
            for at, part in enumerate(node.parts):
                part.line = line
                # What `grep` looks for is not there where a check fails.
                kept = is_check(unwrapped(part.argv)) and all(
                    name == "grep" and not re.search(r" -[a-zA-Z]*[vcL]| --(?!quiet)", " " + " ".join(more.argv))
                    for name, more in zip(names[at + 1:], node.parts[at + 1:]))
                states = {(failed or one.last and (state.piped or kept), self.back(one, state)) for failed, before in states
                          for _, one in self.run(part, before._replace(last=state.last), free or node.turned, fed)}
                fed = fed or self.downloads(part)
            ways = self.stops({one._replace(last=1 if failed else one.last) for failed, one in states}, free or node.turned)
        # `!` turns the result of a `break` round too, but not that of an `exit`.
        return {(end, one._replace(last=1 - one.last) if node.turned and end not in ("exit", "return") else one)
                for end, one in ways}

    def group(self, node, state, free, fed):
        return self.run(node.parts[0], state, free, fed)

    def subshell(self, node, state, free, fed):
        return self.stops({self.back(one, state) for _, one in self.run(node.parts[0], state, free, fed)}, free)

    def choice(self, node, state, free, fed):
        found, ways = set(), {("", state)}
        for condition, part in zip(node.parts[:-1:2], node.parts[1::2]):
            asked = {way for end, one in ways for way in self.run(condition, one, True, fed)}
            found |= {way for way in asked if way[0]}
            for end, one in asked:
                found |= set() if end or one.last else self.run(part, one, free, fed)
            ways = {way for way in asked if not way[0] and way[1].last}
        for _, one in ways:
            found |= self.run(node.parts[-1], one, free, fed) if node.parts[-1] else {("", one._replace(last=0))}
        return found

    def case(self, node, state, free, fed):
        found = set() if node.whole else {("", state._replace(last=0))}
        for part in node.parts:
            found |= self.run(part, state, free, fed)
        return found

    def loop(self, node, state, free, fed):
        condition, body = node.parts
        # With each state goes the result of the body before it, which is that of the loop.
        found, seen, todo = set(), set(), {(state, 0)}
        if not condition and not node.whole:
            found.add(("", state._replace(last=0)))

        def onward(ways):
            """Returns the states behind some ways through a part of the loop that stay in it."""
            stay = set()
            for end, one in ways:
                kind, _, deep = end.partition(" ")
                if kind not in ("break", "continue"):
                    (stay if not end else found).add(one if not end else (end, one))
                elif int(deep) > 1 and self.loops > 1:
                    found.add((f"{kind} {int(deep) - 1}", one))
                elif kind == "break":
                    found.add(("", one))
                else:
                    stay.add(one)
            return stay

        self.loops += 1
        while todo:
            state, result = todo.pop()
            seen.add((state, result))
            asked = self.run(condition, state, True, fed) if condition else {("", state)}
            if any(end.startswith("continue") for end, _ in asked):
                # Shells differ in what they do there.
                raise Unsettled("`continue` in the condition of a loop")
            for one in onward(asked):
                one = changed(one, any_of(node.sets))
                if condition and bool(one.last) != (node.word == "until"):
                    found.add(("", one._replace(last=result)))
                    continue
                for after in onward(self.run(body, one, free, fed)):
                    todo.update({(after, after.last)} - seen)
                    if not condition:
                        found.add(("", after))
        self.loops -= 1
        return found

    def function(self, node, state, _free, _fed):
        return {("", state._replace(last=0))}

    def simple(self, node, state, free, fed):
        states = {state if node.scripts else state._replace(last=0)}
        for text in node.scripts:
            states = self.within(text, states, free)
        fed = fed or any(self.downloads(self.tree(text)) for text in node.scripts)
        own = unwrapped(node.argv)
        names = any_of(assigned(node.argv) | assigned(own))
        if own and (own[0] in self.functions or own[0] in ("shift", "set")):
            names += r"|[\d@*]"
        elif own and own[0] in (".", "source"):
            names = r"\w"
        states = {changed(one, names) for one in states}
        if not own:
            # The result of `A=$(…)` is that of the script.
            return self.stops(states, free)
        found = set()
        for one in states:
            found |= self.runs(node, own, one._replace(last=state.last), free, fed)
        if node.argv[0] == "exec" and own:
            return {("exit", one) for _, one in found}
        return found

    def runs(self, node, own, state, free, fed):
        """Follows a command by its words `own`, from its name on."""
        name, words = base(own[0]), own[1:]
        given = {last(word) for word in node.words} & set(state.open[1] if state.open else ())
        starts = RUNS.fullmatch(name)
        if state.open and (fed and starts or given and (starts or name in given | INSTALLS)):
            raise Unchecked
        if any(path in node.words and (starts or path == own[0]) for path in state.added):
            raise Unchecked
        if name in PRINTS:
            self.said += node.words
        if name in ("cd", "pushd", "popd") and state.open and not all(path.startswith("/") for path in state.open[2] or {""}):
            # The same path is that of another file there.
            state = state._replace(open=(None, state.open[1], frozenset()))
        ended = self.ends(name, words, state)
        if ended is not None:
            return ended
        if name == "set":
            strict, piped, _, _ = switches(words, state.strict, state.piped)
            return {("", state._replace(strict=strict, piped=piped, last=0))}
        if own[0] in self.functions:
            return self.call(own[0], state, free, fed)
        script, is_new, (strict, piped) = self.script(node)
        if script is not None:
            if not is_new:
                return self.run(self.tree(script), state, free, fed)
            inner, self.loops, loops = state._replace(strict=strict, piped=piped, last=0), 0, self.loops
            ways, self.loops = self.run(self.tree(script), inner, False, fed), loops
            return self.stops({self.back(one, state) for _, one in ways}, free)
        if node.below and not starts and any(client in node.below for client in CLIENTS):
            # It writes a script, as far as anybody can tell.
            for _, one in self.run(self.tree(node.below), state._replace(strict=False), free, fed):
                if one.open and one.open != state.open:
                    raise Unchecked
        good, bad = state._replace(last=0), state._replace(last=1)
        if is_check(own):
            listed = {path.lstrip("*") for word in [*getattr(node, "line", node.words), *self.said, node.below]
                      for path in re.split(r"\s+|\\n", word)}
            return self.stops({good._replace(open=None, added=state.added - listed, failed=False),
                               bad._replace(failed=True)}, free)
        if fetched_by(node):
            paths, called = frozenset(written(node)), tuple(node.words)
            # What a script within says may be new each time.
            paths, called = [None if any("$()" in word for word in one) else one for one in (paths, called)]
            # The same command once more, or another for the same file, takes the place of the first.
            if state.open and not (called and called == state.open[0]) and not (paths and paths == state.open[2]):
                raise Unchecked
            names = frozenset(map(last, written(node)))
            return self.stops({good._replace(open=(called, names, paths or frozenset()), failed=False), bad}, free)
        if name in PRINTS | {"true"} or state.failed and name in TIDIES:
            return {("", good)}
        if name in ("test", "[") and words[:1] == ["$?"] and len(words) == 3 + (name == "[") and words[2] == "0" \
                and words[1] in ("-eq", "=", "==", "-ne", "!=", "-gt"):
            return self.stops({state._replace(last=int(bool(state.last) == (words[1] in ("-eq", "=", "=="))))}, free)
        return self.stops({bad} if name == "false" else {good, bad}, free)

    def ends(self, name, words, state):
        """Returns the ways on behind what ends a script or a part of it, or None for any other command."""
        if name in ("exit", "return"):
            said = words[0] if words else "$?"
            results = {state.last} if said == "$?" else {int(said) % 256 and 1} if said.isdigit() else {0, 1}
            return {(name, state._replace(last=one)) for one in results}
        if name in ("break", "continue"):
            if words and not re.fullmatch(r"[1-9]", words[0]):
                raise Unsettled(f"`{name} {words[0]}`")
            if not self.loops:
                # It does nothing there.
                return {("", state._replace(last=0))}
            return {(f"{name} {words[0] if words else 1}", state._replace(last=0))}
        if name == "kill" and "$$" in words:
            return {("exit", state._replace(last=1))}
        if name == "trap" and re.search(r"\bexit\s+0\b", words[0] if words else ""):
            raise Unsettled("`trap` with an end that is well")
        return None

    def call(self, name, state, free, fed):
        if self.called.count(name) > 1:
            raise Unsettled(f"{name} calls itself")
        self.called.append(name)
        self.reached.add(name)
        found = {("" if end == "return" else end, one) for of in self.functions[name]
                 for end, one in self.run(of.parts[0], state, free, fed)}
        self.called.pop()
        return {way for end, one in found for way in ({(end, one)} if end else self.stops({one}, free))}


def fetches(run, added=None, strict=False, piped=False):
    """Returns why a RUN is wrong that fetches something, or None: on no way through it may
    a program run what curl or wget fetched, the next download begin or the RUN end well
    before a check of a checksum has passed. A path of `added` that a check is given is
    taken out. `strict` and `piped` are the settings of the shell, `-e` and `pipefail`."""
    added = {} if added is None else added
    if not any(word in run for word in CLIENTS) and not any(path in run for path in added):
        return None
    follower = Follower()
    try:
        script = follower.tree(run)
        ways = follower.run(script, State(None, frozenset(added), strict, piped, 0, False))
        if any(one.open for _, one in ways if not one.last):
            raise Unchecked
        # One that is defined and called by nothing that is seen here.
        for name, all_ in follower.functions.items():
            if name not in follower.reached and any(follower.downloads(one.parts[0]) for one in all_):
                raise Unsettled(f"nothing calls {name}")
    except Unchecked:
        return "RUN fetches a file without its checksum, or runs one before the check"
    except (Unsettled, RecursionError) as error:
        return f"RUN fetches a file in a script that can't be followed here: {error}"
    for path in [path for path in added if not any(path in one.added for _, one in ways if not one.last)]:
        del added[path]
    return None


def dockerfile(text):
    """Returns the line and the image of each FROM, and what is wrong of itself."""
    images, fetched, loaded, stages, values = [], {}, [], {"scratch"}, {}
    strict = piped = False
    lines = text.splitlines()
    mark = next((found[1] for line in lines[:2] for found in [re.match(r"#\s*escape\s*=\s*(\S)\s*$", line, re.I)] if found), "\\")
    # What reads the file is an image too. It is named before anything else.
    for number, line in enumerate(lines, 1):
        said = re.match(r"\ufeff?#\s*(\w+)\s*=\s*(\S+)", line)
        if not said:
            break
        if said[1].lower() == "syntax":
            images.append((number, said[2]))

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
            inside += "\n" + end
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
            fetched, strict, piped = {}, False, False
            if words[0].lower() not in stages:
                images.append((start, words[0]))
            if len(words) == 3 and words[1].upper() == "AS":
                stages.add(words[2].lower())
        elif order in ("ARG", "ENV"):
            values.update((name, value.strip("\"'")) for name, _, value in (word.partition("=") for word in words if "=" in word))
            if order == "ENV" and len(words) > 1 and "=" not in words[0]:
                values[words[0]] = " ".join(words[1:])
        elif order == "SHELL":
            shell = words and words[0].rsplit("/", 1)[-1] in SHELLS
            strict, piped, _, _ = switches(words[1:] if shell else [], False, False)
        elif order in ("COPY", "RUN", "ADD"):
            for option in options:
                found = re.match(r"--(?:from=|mount=\S*\bfrom=)([^,\s]+)", option)
                # A number is a stage by its place.
                if found and found[1].lower() not in stages and not found[1].isdigit():
                    images.append((start, found[1]))
        if order == "ADD":
            sums = [valued(option[11:]) for option in options if option.startswith("--checksum=")]
            for source in map(valued, words[:-1]):
                git = re.match(r"git@|git://|ssh://|https?://\S+\.git(#|\?|$)", source)
                # What begins with a variable that has no value may be an address too.
                if not re.match(r"(https?|git|ssh)://|git@|\$", source) or git and re.search(r"[#=][0-9a-f]{40}$", source):
                    continue
                if not any(CHECKSUM.fullmatch(one) or git and re.fullmatch(r"[0-9a-f]{40}", one) for one in sums):
                    folder = words[-1].endswith("/")
                    fetched[words[-1] + last(source) if folder else words[-1]] = start
        elif order == "RUN":
            first = begins.sub(" ", rest).strip()
            script, own = rest + inside + "\n", (strict, piped)
            if inside and not first:
                # The lines are the script, of the shell or of what their first one names.
                script = inside.partition("\n")[2].rpartition("\n")[0]
                line = re.match(r"\s*#!\s*(\S+)(.*)", script)
                named = [word for word in f"{line[1]} {line[2]}".split() if word != "-S" and not word.endswith("/env")] if line else []
                if named:
                    own = switches(named[1:], False, False)[:2]
                    script = script if named[0].rsplit("/", 1)[-1] in SHELLS else ""
            why = fetches(script, fetched, *own)
            if why:
                loaded.append((start, why))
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
    images, wrong, path, block, braces = [], [], [], None, 0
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
        if re.match(r"\?(\s|$)|\"[^\"]*\\[^\"]*\"\s*:", rest):
            wrong.append((number, "a key in this form can't be read: write it as `key: value`"))
        found = re.match(r"(?:[&!]\S+\s+)*([\"']?)([\w.$-]+)\1\s*:(?:\s+(.*))?$", rest)
        key, value = (found[2], found[3] or "") if found else ("", rest)
        if found:
            path.append((column, key))
        names = [name for _, name in path]
        job = names[:1] == ["jobs"] and (names[2:] in (["container"], ["container", "image"])
                                         or len(names) == 5 and names[2] == "services" and key == "image")
        if re.match(r"(?:[&!]\S+\s+)*[|>][-+\d]*\s*(#.*)?$", value):
            block = column
        # Within braces that an earlier line opened, a key may stand behind another.
        begins = re.match(r"(?:[&!]\S+\s+)*[{\[]", value)
        inline = set(re.findall(r"[{,\[]\s*[\"']?(uses|image|container|services)[\"']?\s*:", value)
                     ) if begins or braces else set()
        if begins or braces:
            signs = re.sub(r"\$\{\{.*?\}\}|\"[^\"]*\"|'[^']*'|(^|\s)#.*", "", rest)
            braces = max(0, braces + len(re.findall(r"[{\[]", signs)) - len(re.findall(r"[}\]]", signs)))
        if names[:1] == ["runs"]:
            unread = inline & {"uses", "image"}
        elif not {"strategy", "steps", "with", "env"} & set(names) and names[:1] in ([], ["jobs"]):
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


def is_dockerfile(base, text):
    """Returns whether a file is a Dockerfile, by its name in small letters. One with the
    ending of a program or a page is where its first instruction is that of one."""
    if re.fullmatch(r"(docker|container)file.*\.dockerignore", base):
        return False
    if re.fullmatch(r"(docker|container)file.*\.(md|py|rs|js|ts|go|sh|json)", base):
        return bool(re.match(r"(?:\s*(?:#.*|ARG\s.*)?\n)*\s*FROM\s+\S", text()))
    return bool(re.fullmatch(r"(docker|container)file.*|.*(\.dockerfile|containerfile)", base))


def coded(name, text):
    """Returns the line and the image of each text in a file of code that is one."""
    if name.endswith((".py", ".pyw")):
        texts = [(node.lineno, node.value) for node in ast.walk(ast.parse(text))
                 if isinstance(node, ast.Constant) and isinstance(node.value, str)]
    elif name.endswith(".rs"):
        texts = [(text.count("\n", 0, one.start()) + 1, one["raw"] or one["text"] or "") for one in RUST.finditer(text)]
    else:
        texts = [(number, word) for number, line in enumerate(text.splitlines(), 1)
                 if not re.match(r"\s*(#|//)", line) for word in re.split(r"[\s\"'`,;()\[\]{}<>=|]+", line)]
    # What has a dot and no folder is a host.
    return sorted({(line, one) for line, one in texts
                   if NAMED.fullmatch(one) and not CHECKSUM.fullmatch(one) and not re.match(r"[^/:@]*\.[^/@]*:\d+$", one)})


def settings(path):
    """Returns the exceptions of the project, those of `allow` and of `rust`, and the
    files of `code`."""
    shown = "checks/source/pinned.json"
    try:
        rules = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    except ValueError as error:
        sys.exit(f"{shown} can't be read: {error}")
    if not isinstance(rules, dict) or set(rules) - {"allow", "rust", "code"} \
            or not all(isinstance(images, list if name == "code" else dict) for name, images in rules.items()) \
            or not all(isinstance(name, str) for name in rules.get("code", [])):
        sys.exit(f"{shown} has allow and rust, each with images and their reasons, code with files, and nothing else")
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
    problems, digests, count, actions, used = [], {}, 0, 0, {"allow": set(), "rust": set()}
    names = sorted(filter(None, listed.stdout.decode().split("\0")))
    files = [name for name in names if (root / name).is_file()]
    code = rules.get("code", [])
    problems += [f"pinned.json names {name} under code, which is no file in git" for name in code if name not in files]
    for name in files:
        path, base = root / name, name.rsplit("/", 1)[-1].lower()
        if name in code:
            def read(text, name=name):
                found = coded(name, text)
                return found, [] if found else [(1, "names no image, and pinned.json lists it under code")]
        elif is_dockerfile(base, lambda path=path: path.read_text(encoding="utf-8", errors="replace")):
            read = dockerfile
        elif re.fullmatch(r"\.github/.*\.ya?ml|(.*/)?action\.ya?ml", name):
            read = workflow
        else:
            continue
        try:
            images, wrong = read(path.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, SyntaxError):
            problems.append(f"{name} can't be read as text")
            continue
        problems += [f"{name}:{line}: {why}" for line, why in wrong]
        if read is workflow:
            actions += len(re.findall(r"^[ \t-]*[\"']?uses[\"']?\s*:\s*[\"']?[\w.-]+/[^\s@]+@[0-9a-f]{40}\b",
                                      (root / name).read_text(encoding="utf-8"), re.M))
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
    if not count and not actions:
        problems.append("no image was found, and no action of someone else's")
    for problem in problems:
        print(problem, file=sys.stderr)
    if not problems:
        print(f"{count} images{f' and {actions} actions' if actions else ''} are pinned")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
