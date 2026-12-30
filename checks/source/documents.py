#!/usr/bin/env python3
"""Checks the Markdown documents of this repository, and asks no other host.

Usage: python3 checks/source/documents.py [--packed LIST] [FILE...]

It reads every Markdown file that git knows here or would add, or the FILEs
alone, and reports, each by its file and line:

- a link to a file, a folder or a heading that is not there, also one by the
  repository's own address on GitHub, and a link by a label, [text][label], that has no definition;
- a link from a document that ships with a release to another version than its own
  tag, such as the main branch;
- a heading that goes down more than one level;
- a picture without alternative text, or a link that is a picture alone and
  has no name;
- a code block that names no language;
- a skill for coding agents, skills/<name>/SKILL.md, without its form, which
  https://agentskills.io/specification gives, or with a link that is not a
  whole address, since an installer copies the skill away from the rest.

With --packed, LIST is a file with the path of each file in a package, one on
a line, or - for the standard input. Then a document in the package links by
a path only to what is in the package too.

The settings are in documents.json beside this file, and every one may be left
out:

  repository  the repository's address on GitHub, https://github.com/<owner>/<name>
  released    patterns of documents that ship with a release, and link to its tag
  version     the version whose tag, v<version>, stands for this checkout, or
              the manifest that has it, such as Cargo.toml or package.json
  except      {pattern of files: why they are not read}
  allow       {"<file>: <start of the problem>": why it is no problem}
  names       [{"in": pattern, "find": expression, "known": file}]: whatever
              the expression finds in the documents is also in the known file

A pattern is a path, where * stands for any characters. An exception that is
no longer needed is a problem as well. The exit code is 1 for a problem, and 2
where nothing could be checked."""

import bisect
import fnmatch
import html
import json
import pathlib
import posixpath
import re
import subprocess
import sys
import unicodedata
import urllib.parse

SETTINGS = {"repository": str, "released": list, "version": str, "except": dict,
            "allow": dict, "names": list}
LARGEST = 4 << 20
# Stands for each character of code in a line.
CODE = "\ue000"

FENCE = re.compile(r"^(?:[ \t]|>[ ]?|[-*+][ \t]|\d{1,9}[.)][ \t])*?(`{3,}|~{3,})[ \t]*(.*)$")
# Front matter is YAML between two lines of ---, the first of them the file's first. A
# draft in kramdown-rfc ends it with the name of its first part.
FRONT = re.compile(r"---[ \t]*\n((?:.*\n)*?)---(?:[ \t]+(?:abstract|middle))?[ \t]*(?:\n|$)")
YAML = re.compile(r"(?:\s|#|$|-(?:\s|$)|[\w\"'][^:]*:(?:\s|$)|[\]}])")
ITEM = re.compile(r"^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)")
ATX = re.compile(r"^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$")
UNDERLINE = re.compile(r"^ {0,3}(=+|-+)[ \t]*$")
DEFINITION = re.compile(r"^ {0,3}\[((?:[^\[\]\\]|\\.)+)\]:[ \t]*(?:<([^<>\n]*)>|(\S+))", re.M)
SPAN = re.compile(r"(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)", re.S)
TAG = re.compile(r"<(/?)([a-zA-Z][\w-]*)((?:\s+[^<>\"']*(?:\"[^\"]*\"|'[^']*')?)*)\s*/?>")
ATTRIBUTE = re.compile(r"([\w:-]+)\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^\s\"'>]+))")
# The text of a link may hold pictures, and brackets in pairs.
INNER = r"(?:[^\[\]\\]|\\.|\[(?:[^\[\]\\]|\\.)*\](?:\([^()\n]*\))?)*"
LINK = re.compile(
    r"(?<!\\)(!?)\[(" + INNER + r")\]"
    r"(?:\(\s*(?:<([^<>\n]*)>|((?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))*))"
    r"(?:\s+(?:\"[^\"]*\"|'[^']*'|\([^()]*\)))?\s*\)"
    r"|\[((?:[^\[\]\\]|\\.)*)\])", re.S)
SHORTCUT = re.compile(r"(?<![\\\]])(!?)\[((?:[^\[\]\\]|\\.)+)\](?![\[(:])")
ADDRESS = re.compile(r"https?://[^\s<>\"'`]+")


def blank(text):
    """Returns spaces in the place of `text`, with its lines kept."""
    return re.sub(r"[^\n]", " ", text)


def slug(text):
    """Returns the anchor that GitHub gives a heading of this text."""
    kept = (c for c in text.strip().lower()
            if c in " -_" or unicodedata.category(c)[0] in "LMN"
            or unicodedata.category(c) == "Pc")
    return "".join(kept).replace(" ", "-")


def plain(text):
    """Returns the text that a reader sees of a line of Markdown."""
    spans = []

    def keep(match):
        spans.append(match[2])
        return f"\0{len(spans) - 1}\0"

    text = SPAN.sub(keep, text)
    # From the inside out, for a picture in a link.
    for _ in range(3):
        text = LINK.sub(lambda m: "" if m[1] else m[2], text)
    text = SHORTCUT.sub(lambda m: "" if m[1] else m[2], text)
    text = html.unescape(TAG.sub("", text))
    text = re.sub(r"(?<![\w\\])(_{1,3})(?=\S)(.+?)(?<=\S)\1(?!\w)", r"\2", text)
    text = re.sub(r"(?<!\\)(\*{1,3})(?=\S)(.+?)(?<=[^\s\\])\1", r"\2", text)
    text = re.sub(r"\\([!-/:-@\[-`{-~])", r"\1", text)
    return re.sub(r"\0(\d+)\0", lambda m: spans[int(m[1])], text)


def attributes(text):
    return {m[1].lower(): html.unescape(m[2] or m[3] or m[4] or "")
            for m in ATTRIBUTE.finditer(text)}


def label(text):
    return " ".join(text.split()).casefold()


class Document:
    """What the checks need to know of one file."""

    def __init__(self, text):
        self.problems = []   # (line, problem)
        self.headings = []   # (line, level, text)
        self.links = []      # (line, target)
        self.anchors = set()
        self.front = None
        text = text.replace("\r\n", "\n").lstrip("\ufeff")
        front = FRONT.match(text)
        # A line of --- is also a rule in Markdown, and what follows is then read.
        if front and all(YAML.match(line) for line in front[1].split("\n")):
            self.front = front[1]
            text = blank(front[0]) + text[front.end():]
        self.body = text
        prose = self._without_blocks(text)
        self._headings(prose)
        # Code holds no link, and yet is a name for one.
        prose = SPAN.sub(lambda m: re.sub(r"[^\n]", CODE, m[0]), prose)
        self._starts = [0] + [m.end() for m in re.finditer("\n", prose)]
        self._tags(prose)
        self._read_links(prose)

    def _line(self, at):
        return bisect.bisect_right(self._starts, at)

    def _without_blocks(self, text):
        """Blanks comments and blocks of code, and reports a block that names
        no language."""
        out, fence, in_list, after_blank, comment = [], None, False, True, False
        for number, line in enumerate(text.split("\n"), 1):
            if fence:
                closes = re.match(r"^[ \t>]*(`{3,}|~{3,})[ \t]*$", line)
                if closes and closes[1][0] == fence[0] and len(closes[1]) >= len(fence):
                    fence = None
                out.append("")
                continue
            if not comment:
                opens = FENCE.match(line)
                if opens and not (opens[1][0] == "`" and "`" in opens[2]):
                    fence = opens[1]
                    if not opens[2]:
                        self.problems.append((number, "a code block names no language"))
                    out.append("")
                    continue
                if ITEM.match(line):
                    in_list = True
                elif after_blank and line.strip() and not line[0].isspace():
                    in_list = False
                indented = line.startswith(("    ", "\t")) and line.strip()
                if indented and after_blank and not in_list:
                    out.append("")
                    continue
            kept = []
            rest = line
            while rest:
                if comment:
                    _, end, rest = rest.partition("-->")
                    comment = not end
                else:
                    # A comment that is shown as code is none.
                    start = SPAN.sub(lambda m: blank(m[0]), rest).find("<!--")
                    kept.append(rest if start < 0 else rest[:start])
                    comment = start >= 0
                    rest = "" if start < 0 else rest[start + 4:]
            out.append("".join(kept))
            after_blank = not line.strip()
        if fence:
            self.problems.append((text.count("\n") + 1, "a code block never ends"))
        return "\n".join(out)

    def _headings(self, prose):
        lines = prose.split("\n")
        for number, line in enumerate(lines, 1):
            atx = ATX.match(line)
            before = lines[number - 2] if number > 1 else ""
            if atx:
                self.headings.append((number, len(atx[1]), plain(atx[2] or "")))
            elif UNDERLINE.match(line) and before.strip() and not (
                    ATX.match(before) or ITEM.match(before) or UNDERLINE.match(before)
                    or before.lstrip().startswith(("|", ">", "<"))):
                level = 1 if "=" in line else 2
                self.headings.append((number - 1, level, plain(before)))
        for match in re.finditer(r"<h([1-6])\b[^>]*>(.*?)</h\1\s*>", prose, re.S | re.I):
            line = prose.count("\n", 0, match.start()) + 1
            self.headings.append((line, int(match[1]), " ".join(plain(match[2]).split())))
        self.headings.sort()
        # GitHub numbers those of one text, and passes over what is taken.
        taken = {}
        level = None
        for number, depth, text in self.headings:
            if level and depth > level + 1:
                self.problems.append((number, f"the heading “{text}” goes from level {level} "
                                              f"to {depth}"))
            level = depth
            first = anchor = slug(text)
            while anchor in taken:
                taken[first] += 1
                anchor = f"{first}-{taken[first]}"
            taken[anchor] = 0
            self.anchors.add(anchor)

    def _tags(self, prose):
        link = None
        for match in TAG.finditer(prose):
            closes, name, given = match[1], match[2].lower(), attributes(match[3])
            line = self._line(match.start())
            if name == "a" and closes:
                if link and not re.sub(r"\s", "", plain(prose[link[1]:match.start()])
                                       ) and not link[3]:
                    self.problems.append((link[0], f"the link to {link[2]} has no name"))
                link = None
                continue
            for anchor in ("id", "name"):
                if given.get(anchor) and (anchor == "id" or name == "a"):
                    self.anchors.add(given[anchor])
            if name == "a" and "href" in given:
                self.links.append((line, given["href"]))
                link = [line, match.end(), given["href"], bool(given.get("aria-label"))]
            elif name == "img":
                self.links.append((line, given.get("src", "")))
                if "alt" not in given and not re.search(r"\salt(\s|$)", match[3]):
                    self.problems.append((line, f"the picture {given.get('src')} has no "
                                                "alternative text"))
                if link and given.get("alt"):
                    link[3] = True
            elif name == "source" and "srcset" in given:
                for source in given["srcset"].split(","):
                    if source.strip():
                        self.links.append((line, source.split()[0]))

    def _read_links(self, prose):
        self.labels = {label(m[1]): m[2] or m[3] or "" for m in DEFINITION.finditer(prose)}
        for match in DEFINITION.finditer(prose):
            self.links.append((self._line(match.start(1)), match[2] or match[3] or ""))
        self._inside(prose, 0, False)
        text = DEFINITION.sub(lambda m: blank(m[0]), prose)
        text = LINK.sub(lambda m: blank(m[0]), text)
        text = TAG.sub(lambda m: blank(m[0]), text)
        for match in ADDRESS.finditer(text):
            address = match[0].rstrip(".,;:!?*_|")
            while address.endswith(")") and address.count(")") > address.count("("):
                address = address[:-1]
            self.links.append((self._line(match.start()), address))

    def _inside(self, prose, offset, within):
        """Reads the links in a text that begins at `offset`; `within` says
        that it is the text of a link."""
        for match in LINK.finditer(prose):
            line = self._line(offset + match.start())
            picture, text = match[1], match[2]
            if match[5] is None:
                target = match[3] if match[3] is not None else match[4]
                self.links.append((line, target))
            else:
                name = match[5] or text
                target = self.labels.get(label(name))
                if target is None:
                    self.problems.append((line, f"the label [{name}] has no definition"))
                    continue
            if picture:
                if not text.strip() and not within:
                    self.problems.append(
                        (line, f"the picture {target} has no alternative text: describe it, or "
                               'write <img alt=""> where it only decorates'))
                continue
            self._inside(text, offset + match.start(2), True)
            names = [m[2] for m in LINK.finditer(text) if m[1]]
            names += [attributes(m[3]).get("alt", "") for m in TAG.finditer(text)
                      if m[2].lower() == "img"]
            if not plain(text).strip() and not any(name.strip() for name in names):
                self.problems.append((line, f"the link to {target} has no name"))


class Check:
    def __init__(self, root, settings, packed=None):
        self.root = root
        self.settings = settings
        self.packed = packed
        self.used = set()
        listed = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others",
             "--exclude-standard"], capture_output=True, check=True)
        names = [name for name in listed.stdout.decode().split("\0") if name]
        self.files = {name for name in names if (root / name).is_file()}
        self.folders = {""}
        for name in self.files:
            while "/" in name:
                name = name.rpartition("/")[0]
                self.folders.add(name)
        self.read = {}
        repository = settings.get("repository", "").rstrip("/")
        self.own = None
        if repository:
            path = re.escape(repository.partition("github.com/")[2])
            self.own = re.compile(
                r"https?://(?:www\.)?(?:github\.com/" + path + r"/(?:blob|tree|raw|blame|edit)/"
                r"|raw\.githubusercontent\.com/" + path + r"/(?:refs/(?:heads|tags)/)?)"
                r"([^/?#]+)/?([^?#]*)(?:\?[^#]*)?(?:#(.*))?$", re.I)

    def document(self, name):
        if name not in self.read:
            data = (self.root / name).read_bytes()
            if len(data) > LARGEST:
                raise ValueError(f"{name} is larger than {LARGEST} bytes")
            self.read[name] = Document(data.decode("utf-8"))
        return self.read[name]

    def matches(self, name, setting):
        """Returns whether a pattern of the setting fits, and notes it."""
        fits = [p for p in self.settings.get(setting, ()) if fnmatch.fnmatchcase(name, p)]
        self.used.update((setting, pattern) for pattern in fits)
        return bool(fits)

    def documents(self):
        names = [n for n in sorted(self.files) if n.lower().endswith((".md", ".markdown"))]
        return [n for n in names if not self.matches(n, "except")]

    def target(self, name, address, link):
        """Returns what is wrong with a link to `address`, a path with what
        follows it, from the root of the repository."""
        path, _, anchor = address.partition("#")
        path, anchor = urllib.parse.unquote(path.split("?")[0]), urllib.parse.unquote(anchor)
        folder = path.endswith("/")
        path = posixpath.normpath(path) if path else ""
        path = "" if path == "." else path
        if path.startswith("../") or path == "..":
            return f"{link} leads out of the repository"
        if path in self.folders and path not in self.files:
            readme = posixpath.join(path, "README.md")
            if anchor and readme in self.files:
                path = readme
            else:
                return f"{link} leads to no heading" if anchor else None
        elif path not in self.files or folder:
            return f"{link} leads to no file"
        if not anchor:
            return None
        if path.lower().endswith((".md", ".markdown")):
            # A line of the source, by `?plain=1`.
            if re.fullmatch(r"L\d+(-L\d+)?", anchor) and "plain=1" in address:
                return None
            if re.sub("^user-content-", "", anchor) in self.document(path).anchors:
                return None
            return f"{link} leads to no heading"
        lines = re.fullmatch(r"L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?", anchor)
        if lines:
            last = len((self.root / path).read_bytes().splitlines())
            if 1 <= int(lines[1]) <= int(lines[2] or lines[1]) <= last:
                return None
            return f"{link} leads to no line"
        text = (self.root / path).read_text(encoding="utf-8", errors="replace")
        if re.search(rf"\bid\s*=\s*[\"']?{re.escape(anchor)}\b", text):
            return None
        return f"{link} leads to no place in the file"

    def link(self, name, link):
        released = self.matches(name, "released")
        own = self.own and self.own.match(link)
        if own:
            tag = f"v{self.settings['version']}" if self.settings.get("version") else None
            if released and own[1] != tag:
                where = f"the release's tag, {tag}" if tag else "a tag of the release"
                if tag or own[1] in ("main", "master", "HEAD"):
                    return f"{link} leads from a release to {own[1]}, not to {where}"
            if own[1] not in ("main", "HEAD", tag):
                # Another version's: git may have it, and need not.
                return self.elsewhere(own[1], own[2], link)
            return self.target(name, own[2] + (f"#{own[3]}" if own[3] else ""), link)
        if re.match(r"[a-zA-Z][a-zA-Z0-9+.-]*:", link) or link.startswith("//"):
            return None
        if not link:
            return "a link leads nowhere"
        if re.fullmatch(r"skills/[^/]+/SKILL\.md", name) and not link.startswith("#"):
            return f"{link} is not a whole address, and an installer copies the skill alone"
        if link.startswith("#"):
            address = name + link
        elif link.startswith("/"):
            address = link.lstrip("/")
        else:
            address = posixpath.join(posixpath.dirname(name), link)
        wrong = self.target(name, address, link)
        if wrong is None and self.packed is not None and name in self.packed:
            path = posixpath.normpath(urllib.parse.unquote(re.split(r"[?#]", address)[0]))
            if path not in self.packed and not any(
                    other.startswith(path + "/") for other in self.packed):
                return f"{link} is not in the package"
        return wrong

    def elsewhere(self, ref, path, link):
        def git(*arguments):
            return subprocess.run(["git", "-C", str(self.root), *arguments],
                                  capture_output=True).returncode == 0

        path = urllib.parse.unquote(path).rstrip("/")
        if ref.startswith("-") or not git("rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"):
            return f"{link} leads to {ref}, which this checkout does not have"
        return None if git("cat-file", "-e", f"{ref}:{path}") else f"{link} leads to no file"

    @staticmethod
    def skill(name, document):
        """Yields what is wrong with the form of a skill."""
        if document.front is None:
            yield 1, "the skill has no front matter between two lines of ---"
            return
        front = document.front
        fields = dict(re.findall(r"^([\w-]+):[ \t]*(.*?)[ \t]*$", front, re.M))
        folder = name.split("/")[-2]
        if fields.get("name") != folder:
            yield 1, f"the skill's name is not its folder's, {folder}"
        if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", folder) or len(folder) > 64:
            yield 1, "a skill's name has at most 64 small letters, digits and single hyphens"
        description = fields.get("description", "")
        quoted = re.fullmatch(r"\"(?:[^\"\\]|\\.)*\"|'(?:[^']|'')*'", description)
        if description in ("|", ">", "|-", ">-", "|+", ">+"):
            block = re.search(r"^description:.*\n((?:[ \t]+.*\n|\n)*)", front, re.M)
            description = " ".join(block[1].split())
        elif not quoted and (": " in description or " #" in description):
            yield 1, "the skill's description holds “: ” or “ #”, which YAML reads as its own"
        if not 1 <= len(description) <= 1024:
            yield 1, "the skill's description has 1 to 1024 characters"
        if document.body.count("\n") >= 500:
            yield 1, "the skill has 500 lines or more"

    def problems(self, names):
        """Yields each problem of the documents, by file, line and text."""
        for name in names:
            try:
                document = self.document(name)
            except (OSError, ValueError) as error:
                yield name, 1, f"it could not be read: {error}"
                continue
            found = list(document.problems)
            for line, link in document.links:
                wrong = self.link(name, html.unescape(link))
                if wrong:
                    found.append((line, wrong))
            if re.fullmatch(r"(?:.*/)?skills/[^/]+/SKILL\.md", name):
                found += self.skill(name, document)
            for rule in self.settings.get("names", ()):
                if fnmatch.fnmatchcase(name, rule["in"]):
                    self.used.add(("names", rule["in"]))
                    known = (self.root / rule["known"]).read_text(encoding="utf-8")
                    for match in re.finditer(rule["find"], document.body):
                        if not re.search(rf"(?<!\w){re.escape(match[0])}(?!\w)", known):
                            line = document.body.count("\n", 0, match.start()) + 1
                            found.append((line, f"{rule['known']} does not know {match[0]}"))
            for line, problem in sorted(set(found)):
                allowed = [entry for entry in self.settings.get("allow", {})
                           if f"{name}: {problem}".startswith(entry)]
                self.used.update(("allow", entry) for entry in allowed)
                if not allowed:
                    yield name, line, problem

    def unused(self):
        """Yields each setting that fits nothing."""
        for setting in ("except", "released", "allow"):
            for entry in self.settings.get(setting, ()):
                if (setting, entry) not in self.used:
                    yield f"“{entry}” under “{setting}” is not needed any more"
        for rule in self.settings.get("names", ()):
            if ("names", rule["in"]) not in self.used:
                yield f"“{rule['in']}” under “names” fits no document"


def version_of(manifest):
    """Returns the first version that a manifest gives."""
    text = manifest.read_text(encoding="utf-8")
    found = re.search(r"^\s*\"?version\"?\s*[=:]\s*\"([^\"]+)\"", text, re.M)
    if not found:
        raise ValueError(f"{manifest.name} gives no version")
    return found[1]


def settings_of(file):
    """Reads the settings, and fails for one that nothing here knows."""
    if not file.is_file():
        return {}
    settings = json.loads(file.read_text(encoding="utf-8"))
    for name, value in settings.items():
        if name not in SETTINGS or not isinstance(value, SETTINGS[name]):
            raise ValueError(f"{file.name} has no setting “{name}” of that form")
    for setting in ("except", "allow"):
        for entry, reason in settings.get(setting, {}).items():
            if not isinstance(reason, str) or not reason.strip():
                raise ValueError(f"{file.name}: “{entry}” under “{setting}” has no reason")
    if not re.fullmatch(r"https://github\.com/[\w.-]+/[\w.-]+/?",
                        settings.get("repository", "https://github.com/a/b")):
        raise ValueError(f"{file.name}: the repository's address is no address on GitHub")
    if settings.get("version", "").endswith((".toml", ".json")):
        settings["version"] = version_of(file.resolve().parents[2] / settings["version"])
    return settings


def main(arguments):
    root = pathlib.Path(__file__).resolve().parents[2]
    packed = None
    if arguments[:1] in (["-h"], ["--help"]):
        print(__doc__)
        return 0
    if arguments[:1] == ["--packed"] and len(arguments) > 1:
        source = arguments[1]
        text = sys.stdin.read() if source == "-" else pathlib.Path(source).read_text("utf-8")
        packed = {line.strip().replace("\\", "/") for line in text.splitlines() if line.strip()}
        arguments = arguments[2:]
        if not packed:
            print("documents: the package has no files", file=sys.stderr)
            return 2
    try:
        check = Check(root, settings_of(pathlib.Path(__file__).with_name("documents.json")), packed)
        names = documents = check.documents()
        if arguments:
            names = [posixpath.normpath(name.replace("\\", "/")) for name in arguments]
            missing = [name for name in names if name not in documents]
            if missing:
                raise ValueError(f"no document that is checked: {', '.join(missing)}")
        if packed is not None and not packed.intersection(names):
            raise ValueError("no document is in the package")
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"documents: {error}", file=sys.stderr)
        return 2
    if not names:
        print("documents: there is no document to check", file=sys.stderr)
        return 2
    count = 0
    for name, line, problem in check.problems(names):
        print(f"{name}:{line}: {problem}")
        count += 1
    if not arguments:
        for problem in check.unused():
            print(f"checks/source/documents.json: {problem}")
            count += 1
    links = sum(len(check.document(name).links) for name in names if name in check.read)
    print(f"{len(names)} documents with {links} links: {count or 'no'} problem"
          f"{'' if count == 1 else 's'}")
    return 1 if count else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
