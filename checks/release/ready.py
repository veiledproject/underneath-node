#!/usr/bin/env python3
"""Checks that a release may go out, and prints its notes.

    python3 checks/release/ready.py v1.2.3          fails, with every reason
    python3 checks/release/ready.py --notes 1.2.3   the changelog's section

The settings are in release.json beside this file, and name at least one
crate or package:

    {
      "crates": ["a-macros", "a"],      published on crates.io, in this order
      "programs": ["a-cli"],            released in another way
      "workspace": "native",            where Cargo.toml is, if not at the root
      "packages": ["package.json"],     published on npm, by their manifests
      "python": ["pyproject.toml"],     published on PyPI, by their manifests
      "documents": ["README.md"],       where the install lines are
      "sources": {"git+https://…": "why"},   taken from there all the same
      "candidates": true                1.2.3-rc.1 may be released too
    }

What it asks:

- The tag is `v` and the version, which every crate and package has.
- Nothing keeps a crate or package from being published, and no other crate
  of the workspace could be published by mistake.
- Each asks for the others at exactly this version, and a crate for none that
  is published after it or not at all.
- Cargo.lock has each crate of the workspace at its version, and what they ask for.
- None takes anything from a folder outside the workspace, or from git, an
  address or another registry that `sources` does not give a reason for.
- A package that is for one system or processor is an optional dependency of
  another one in the list.
- The documents install this version, by its number or by its tag, with features
  that exist, and say the
  oldest Rust, Node.js and Python that the manifests ask for.
- The changelog begins with this version's section, with its date and what it
  brings, and nothing is left under "Unreleased".
"""

import datetime
import json
import os
import pathlib
import re
import subprocess
import sys

NUMBER = r"(0|[1-9]\d*)"
RELEASE = rf"{NUMBER}\.{NUMBER}\.{NUMBER}"
SETTINGS = {"crates": [], "programs": [], "workspace": ".", "packages": [], "python": [],
            "documents": [], "sources": {}, "candidates": False}
CRATES_IO = ("registry+https://github.com/rust-lang/crates.io-index",
             "sparse+https://index.crates.io/")


def settings(file):
    given = json.loads(file.read_text(encoding="utf-8"))
    unknown = set(given) - set(SETTINGS)
    if unknown:
        raise ValueError(f"{file.name} has unknown settings: {', '.join(sorted(unknown))}")
    for name, value in given.items():
        if not isinstance(value, type(SETTINGS[name])):
            raise ValueError(f"{file.name}: {name} has the wrong form")
    chosen = {**SETTINGS, **given}
    if not (chosen["crates"] or chosen["programs"] or chosen["packages"] or chosen["python"]):
        raise ValueError(f"{file.name} names nothing to release")
    for source, why in chosen["sources"].items():
        if not isinstance(why, str) or not why.strip():
            raise ValueError(f"{file.name} allows {source} without a reason")
        # An address begins with less than a host as well, and so would every other.
        if not re.search(r"[:/][\w@.~-]", source):
            raise ValueError(f"{file.name}: `sources` has `{source}`, which is no address")
    return chosen


class Sources:
    """What comes from elsewhere, and whether the settings give a reason."""

    def __init__(self, allowed):
        self.allowed, self.used, self.told = allowed, set(), set()

    def wrong(self, who, what, source):
        """Yields the problem, unless an entry begins the address."""
        entry = next((one for one in self.allowed if source.startswith(one)), None)
        if entry is not None:
            self.used.add(entry)
        elif (what, source.partition("#")[0]) not in self.told:
            self.told.add((what, source.partition("#")[0]))
            yield f"{who} takes {what} from {source}"

    def unused(self):
        for source in sorted(set(self.allowed) - self.used):
            yield f"`sources` allows {source}, from which nothing is taken"


def metadata(root):
    ran = subprocess.run(
        [os.environ.get("CARGO", "cargo"), "metadata", "--no-deps", "--offline",
         "--format-version=1"], cwd=root, capture_output=True, text=True, encoding="utf-8")
    if ran.returncode:
        raise ValueError(f"cargo metadata failed: {ran.stderr.strip()}")
    said = json.loads(ran.stdout)
    return {package["name"]: package for package in said["packages"]}, pathlib.Path(said["workspace_root"])


def crates(found, chosen, version, sources):
    """Yields what is wrong with the crates of a workspace."""
    published, programs = chosen["crates"], chosen["programs"]
    folders = {pathlib.Path(package["manifest_path"]).parent for package in found.values()}
    for name in published + programs:
        if name not in found:
            yield f"the workspace has no crate {name}"
        elif found[name]["version"] != version:
            yield f"{name} is at {found[name]['version']}"
    for name, package in found.items():
        # Null where it may be published anywhere, and otherwise a list of
        # registries, which is empty for `false`.
        may = package["publish"]
        if name in published and may is not None:
            yield f"the manifest of {name} limits where it is published"
        if name not in published and may != []:
            yield f"{name} is not published, and its manifest does not say `publish = false`"
        if name not in published + programs:
            continue
        for wanted in package["dependencies"]:
            other = wanted["name"]
            if wanted.get("path") is None:
                source = wanted.get("source")
                if source and source not in CRATES_IO:
                    yield from sources.wrong(name, other, source)
                continue
            if pathlib.Path(wanted["path"]) not in folders:
                yield f"{name} takes {other} from a folder outside the workspace: {wanted['path']}"
                continue
            # Cargo leaves a development dependency without a version out.
            if wanted["kind"] == "dev" and wanted["req"] == "*":
                continue
            if name in published and other not in published:
                yield f"{name} needs {other}, which is not published"
            elif name in published and published.index(other) >= published.index(name) \
                    and wanted["kind"] != "dev":
                yield f"{name} is published before {other}, which it needs"
            elif other in published + programs:
                if wanted["req"] != f"={version}" and (other in published or wanted["req"] != "*"):
                    yield f"{name} asks for {other} {wanted['req']}, not ={version}"
            # One that is not released may have a version of its own.
            elif wanted["req"] not in ("*", f"={found[other]['version']}" if other in found else version):
                yield f"{name} asks for {other} {wanted['req']}, and not for exactly the one it is built with"


def locked(text, members, sources):
    """Yields what Cargo.lock takes from elsewhere, also where a `[patch]` or a
    dependency's own dependency brings it."""
    for block in text.split("[[package]]")[1:]:
        name = re.search(r'(?m)^name = "(.*)"', block)
        source = re.search(r'(?m)^source = "(.*)"', block)
        if not name:
            raise ValueError("Cargo.lock has a package without a name")
        if source and source[1] not in CRATES_IO:
            yield from sources.wrong("Cargo.lock", name[1], source[1])
        if not source and name[1] not in members:
            yield f"Cargo.lock takes {name[1]} from a folder outside the workspace"


def accounted(text, found):
    """Yields what Cargo.lock lacks of the crates of the workspace, since one that is
    empty or old shows nothing of what a release takes."""
    have = {}
    for block in text.split("[[package]]")[1:]:
        said = dict(re.findall(r'(?m)^(name|version) = "(.*)"', block.partition("[[")[0]))
        have.setdefault(said.get("name"), set()).add(said.get("version"))
    for name, package in sorted(found.items()):
        if package["version"] not in have.get(name, ()):
            yield f"Cargo.lock has no {name} {package['version']}: it is not the one of this workspace"
            continue
        for other in sorted({wanted["name"] for wanted in package["dependencies"]} - set(have) - set(found)):
            yield f"Cargo.lock has no {other}, which {name} asks for"


def packages(root, files, version, sources):
    """Yields what is wrong with the packages for npm."""
    every = {file: json.loads((root / file).read_text(encoding="utf-8")) for file in files}
    names = {package.get("name") for package in every.values()}
    optional = {name for package in every.values() for name in package.get("optionalDependencies", {})}
    for file, package in every.items():
        if package.get("version") != version:
            yield f"{file} is at {package.get('version')}"
        if package.get("private"):
            yield f"{file} is private"
        # npm installs such a package where it fits, if something asks for it.
        if any(package.get(one) for one in ("os", "cpu", "libc")) and package.get("name") not in optional:
            yield f"no package has {package.get('name')}, of {file}, as an optional dependency"
        for kind in ("dependencies", "optionalDependencies", "peerDependencies"):
            for name, wanted in package.get(kind, {}).items():
                if name in names and wanted != version:
                    yield f"{file} asks for {name} {wanted}, not {version}"
                elif re.match(r"(file|link|portal|workspace):|[.~]?\.?/", wanted):
                    yield f"{file} takes {name} from a folder"
                elif re.match(r"(?!npm:)[\w.+-]+:|[\w.-]+/[\w.-]+", wanted):
                    yield from sources.wrong(file, name, wanted)


def pythonic(version):
    """The version as Python writes it: 1.2.3rc1 for 1.2.3-rc.1."""
    return version.replace("-rc.", "rc")


def same_name(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def projects(root, files):
    """The `[project]` of each pyproject.toml, with what builds it."""
    if not files:
        return {}
    try:
        import tomllib  # pylint: disable=import-outside-toplevel
    except ImportError:
        raise ValueError("a pyproject.toml is read by Python 3.11 or later") from None
    every = {}
    for file in files:
        said = tomllib.loads((root / file).read_text(encoding="utf-8"))
        if "name" not in said.get("project", {}):
            raise ValueError(f"{file} has no [project] with a name")
        every[file] = {**said["project"], "build": said.get("build-system", {}).get("requires", [])}
    return every


def python(every, chosen, version, sources):
    """Yields what is wrong with the packages for PyPI."""
    wanted, names = pythonic(version), {same_name(project["name"]) for project in every.values()}
    for file, project in every.items():
        if "version" in project.get("dynamic", []):
            # Its build takes the version from a crate, so that one has to be asked.
            if not chosen["crates"] + chosen["programs"]:
                yield f"{file} takes its version from elsewhere, and no crate is named that has it"
        elif project.get("version") not in (wanted, version):
            yield f"{file} is at {project.get('version')}, not {wanted}"
        if any(one.startswith("Private ::") for one in project.get("classifiers", [])):
            yield f"{file} is private"
        for key in ("dependencies", "optional-dependencies"):
            if key in project.get("dynamic", []):
                yield f"{file} takes its {key} from elsewhere, where nothing here can tell what they are"
        # What builds it, it takes too.
        needs = [*project.get("build", []), *project.get("dependencies", []),
                 *(one for more in project.get("optional-dependencies", {}).values() for one in more)]
        for need in needs:
            parts = re.match(r"\s*([\w.-]+)\s*(?:\[[^\]]*\])?\s*([^;]*)", need)
            if not parts:
                raise ValueError(f"{file}: `{need}` can't be read")
            name, asked = parts[1], parts[2].strip().strip("()").replace(" ", "")
            if asked.startswith("@file:"):
                yield f"{file} takes {name} from a folder"
            elif asked.startswith("@"):
                yield from sources.wrong(file, name, asked[1:])
            elif same_name(name) in names and asked not in (f"=={wanted}", f"=={version}"):
                yield f"{file} asks for {name} {asked or 'at any version'}, not =={wanted}"


def takes(asked, version, exact):
    """Whether a requirement as documents have it takes this version, each part of it: as
    Cargo and npm read one, the first part that is not 0 is the same. `exact` is of a
    command that installs a whole version as it stands."""
    return all(takes_one(part, version, exact)
               for part in re.split(r"\s*,\s*|(?<=[\w.])\s+(?=[<>=~^])", asked.strip()))


def takes_one(asked, version, exact):
    form = re.fullmatch(r"(\^|~=?|={1,3}|[<>]=?|)\s*v?((\d+)(?:\.(\d+))?(?:\.(\d+))?((?:-?rc\.?\d+)?))", asked)
    if not form:
        return False
    sign, asked = form[1], form[2]
    if form[6]:
        return sign not in ("<", ">") and pythonic(asked) == pythonic(version)
    # A candidate is only taken by a requirement that names one.
    if "-" in version:
        return False
    given = [int(part) for part in form.groups()[2:5] if part is not None]
    whole = [int(part) for part in version.split(".")]
    have = whole[:len(given)]
    if sign.startswith("=") or (exact and not sign):
        # `==1.1` is 1.1.0, and `=1.1` and npm's `1.1` are any 1.1.
        return given + [0] * (3 - len(given)) == whole if sign in ("==", "===") else given == have
    if sign == "<":
        return whole < given + [0] * (3 - len(given))
    if sign == "<=":
        return have <= given
    if sign == ">" and have <= given:
        return False
    if sign == "~=" and given[:-1] != have[:-1]:
        return False
    if sign == "~" and given[:2] != have[:2]:
        return False
    first = next((at for at, part in enumerate(whole) if part), 2)
    return given[:first + 1] == have[:first + 1] and given <= have


INSTALL = re.compile(r"\b(?:cargo (?:add|install)|npm (?:i|install|add)|(?:yarn|pnpm) add|pip3? install|uv add)\b")
# The features that a command asks for: before the name, all in quotes or one word, and
# behind it all up to the next option.
BEFORE_NAME = re.compile(r"(?<![\w-])(?:--features[ =]|-F[ =]?)(?:([\"'])(.*?)\1|[\"']?([\w,/-]+))")
BEHIND_NAME = re.compile(r"(?<![\w-])(?:--features[ =]|-F[ =]?)[\"']?([\w,/ -]+?)(?=[\"'`]|\s-|\s*$)")


def commands(line):
    """Yields each command of a line that installs something, up to the next one or to
    `&&`, with how much of it can name what is installed. A command in backticks names
    it there, unless they hold no more than `cargo add`."""
    starts = [one.start() for one in INSTALL.finditer(line)]
    for start, end in zip(starts, [*starts[1:], len(line)]):
        text = line[start:end].partition("&&")[0]
        inside = text.partition("`")[0] if line.count("`", 0, start) % 2 else text
        yield text, len(text if INSTALL.fullmatch(inside.strip()) else inside)


def taken(line, name):
    """Yields where a line takes `name`: the text, and its part up to the name, of a
    command or else of a table."""
    word, found = re.escape(name), False
    for text, end in commands(line):
        # A crate goes behind the address too: cargo add --git … --tag v1.2.3 a.
        named = re.compile(rf"{INSTALL.pattern}.*?(?<![\w./@-]){word}(?![\w/-])").match(text, 0, end)
        if named:
            found = True
            yield text, named, None
    table = None if found else re.match(rf"\s*\"?{word}\"?\s*[=:]\s*(?=[\"{{])", line)
    if table:
        yield line, None, table


# The oldest version in words: "supported back to 1.92", "versions back to 1.92 work too",
# "1.92 is the oldest supported", "the oldest version is 1.92".
NUMBER = r"[*_`]*v?(\d+(?:\.\d+)*)[*_`]*"
OLDEST = re.compile(rf"\b(?:supported|versions?|releases?)\s+(?:\w+\s+){{0,3}}?back\s+to\s+(?:[A-Z][\w.]*\s+)?{NUMBER}"
                    rf"|(?<![\w.]){NUMBER}\s+is\s+the\s+oldest\b"
                    rf"|\boldest\b(?:\s+[*_`]*[\w.]+[*_`]*){{0,4}}?\s+is\s+{NUMBER}", re.I)
LANGUAGES = {"Rust": r"\bRust\b", "Node.js": r"\bNode(?:\.js)?\b", "Python": r"\bPython\b"}


def oldest_said(text):
    """Yields each oldest version that a document gives in words, with its language and
    where it stands. The language is the last one named before it in its paragraph,
    or else the first one after it there."""
    for paragraph in re.finditer(r"(?:[^\n]*\S[^\n]*(?:\n|$))+", text):
        named = sorted((one.start(), name) for name, word in LANGUAGES.items() for one in re.finditer(word, paragraph[0]))
        for one in OLDEST.finditer(paragraph[0]):
            group = one.lastindex
            before = [name for start, name in named if start < one.start(group)]
            after = [name for start, name in named if start > one.start(group)]
            if before or after:
                yield before[-1] if before else after[0], one[group], paragraph.start() + one.start(group)


def documents(root, files, known, least, version):
    """Yields what the documents say that is not so. `known` has the name of
    everything that is installed, with its features, or None for those that have
    none, and `least` the oldest version of each language's own tools."""
    installs, said = 0, {name: set() for name in least}
    for file in files:
        text = (root / file).read_text(encoding="utf-8")
        for number, line in enumerate(text.splitlines(), 1):
            where = f"{file}:{number}"
            every = [(name, features, *one) for name, features in known.items() for one in taken(line, name)]
            for name, features, line, named, table in every:
                installs += 1
                rest = line[(named or table).end():]
                quote = line[:(named or table).end() - len(name)][-1:]
                # Within quotes it may have spaces and what a shell would take for itself.
                asked = (quote in "\"'" and re.match(rf"(?:\[[^\]]*\])?@?([\w.^~=<>][^{quote}]*){quote}", rest)
                         or re.match(r"(?:\[[^\]]*\])?@?((?:<=?\s*\d)?[\w.^~=>-]+(?:,\s*[<>=~]+[\w.]+)*)", rest)) if named else \
                    re.match(r'"([^"]+)"', rest) or re.search(r'\bversion\s*=\s*"([^"]+)"', rest)
                asked = asked or (re.search(r"--version[ =](?:[\"']([^\"']+)|([\w.^~=-]+))", line[named.start():]) if named else None)
                asked = asked and next(filter(None, asked.groups()))
                exact = bool(named) and "cargo add" not in named[0]
                if asked and asked not in ("latest", "next") and not takes(asked, version, exact):
                    yield f"{where} installs {name} {asked}, not {version}"
                whole = line[(named or table).start():]
                if re.search(r"--git\b" if named else r"\bgit\s*=", whole):
                    tag = re.search(r"--tag[ =][\"']?([^\s\"'`]+)" if named else r"\btag\s*=\s*\"([^\"]+)\"", whole)
                    if not tag or tag[1] != f"v{version}":
                        yield f"{where} installs {name} from {'the tag ' + tag[1] if tag else 'no tag'}, not v{version}"
                chosen = [one[2] or one[3] or "" for one in BEFORE_NAME.finditer(named[0])] if named else []
                chosen += [one[1] for one in BEHIND_NAME.finditer(rest)]
                chosen += re.findall(r"\bfeatures\s*=\s*\[([^\]]*)\]", rest)
                for feature in re.split(r"[\s,\"]+", ",".join(chosen)) if features is not None else []:
                    if feature and feature not in features:
                        yield f"{where} names the feature {feature}, which {name} has not"
        for name, oldest, start in oldest_said(text):
            # Rust's has two parts at least, and one of a single number is of something else.
            if name in least and (name != "Rust" or "." in oldest):
                said[name].add(oldest)
                if name == "Rust" and short(oldest) not in map(short, least[name]):
                    line = text.count("\n", 0, start) + 1
                    yield f"{file}:{line} says that {oldest} is the oldest Rust, not {' or '.join(sorted(least[name]))}"
        for name in least:
            word = {"Node.js": r"Node(?:\.js)?"}.get(name, name)
            for one in re.finditer(rf"\b{word}\s+v?(\d+(?:\.\d+)*)(\s+(?:or|and)\s+(?:later|newer|up)|\+)?", text):
                line = text.count("\n", 0, one.start()) + 1
                sentence = re.split(r"\.\s|\n\s*\n|\|", text[one.start(1):], maxsplit=1)[0]
                said[name].update(re.findall(r"\d+(?:\.\d+)*", sentence))
                # Of Rust there is one oldest version, and of the others a page may
                # speak of a newer one that a part of it needs.
                if name == "Rust" and one[2] and short(one[1]) not in map(short, least[name]):
                    yield f"{file}:{line} says Rust {one[1]} or later, not {' or '.join(sorted(least[name]))}"
    if files and not installs:
        yield "the documents say nowhere how it is installed"
    for name, oldest in least.items():
        for one in sorted(oldest) if files else []:
            if short(one) not in map(short, said[name]):
                yield f"the documents don't say that it needs {name} {short(one)}"


def short(version):
    """22.19.0 as people write it: 22.19, and 24 for 24.0."""
    return re.sub(r"(\.0)+$", "", version)


def sections(changelog):
    """Returns the changelog's sections: each heading's name, what follows the
    name, and the text."""
    found, code = [], False
    for line in changelog.splitlines():
        if line.lstrip().startswith(("```", "~~~")):
            code = not code
        heading = None if code else re.match(r" {0,3}##\s+\[?([^\]\s]+)\]?(.*)", line) \
            or re.match(r" {0,3}#+\s+\[?(unreleased)\]?\s*()$", line, re.I)
        if heading:
            found.append((heading[1], heading[2], []))
        elif found and (code or not re.match(r"\[[^\]]+\]: ", line)):
            found[-1][2].append(line)
    return [(name, rest.strip(), "\n".join(lines).strip()) for name, rest, lines in found]


# Code, in which a comment is text, then a comment, and then one that has no end.
COMMENT = re.compile(r"(^[ \t]*(```|~~~).*?^[ \t]*\2|`[^`\n]+`)|<!--.*?-->|^ {0,3}(?P<open><!--)", re.M | re.S)


def shown(changelog):
    """The changelog without its comments, which nobody sees who reads the page."""
    return COMMENT.sub(lambda one: one[1] or one["open"] or "", changelog)


def said(body):
    """What a section says beside its headings and comments."""
    return re.sub(r"(?m)^#+ .*$", "", shown(body)).strip()


def changes(changelog, version, today):
    """Yields what is wrong with the changelog."""
    if any(one["open"] for one in COMMENT.finditer(changelog)):
        yield "the changelog has a comment that does not end, so all behind it is hidden"
    found = sections(shown(changelog))
    # Wherever it stands: one below the release is as easily forgotten.
    if any(said(body) for name, _, body in found if name.lower() == "unreleased"):
        yield 'the changelog still has changes under "Unreleased"'
    found = [one for one in found if one[0].lower() != "unreleased"]
    names = [name for name, _, _ in found]
    if version not in names:
        yield f"the changelog has no section for {version}"
        return
    if names[0] != version:
        yield f"the changelog begins with {names[0]}, not {version}"
    if names.count(version) > 1:
        yield f"the changelog has two sections for {version}"
    _, rest, body = found[names.index(version)]
    dated = re.fullmatch(r"- (\d{4}-\d\d-\d\d)", rest)
    try:
        date = datetime.date.fromisoformat(dated[1]) if dated else None
    except ValueError:
        date = None
    if date is None:
        yield f"the changelog's section has no date: ## [{version}] - YYYY-MM-DD"
    elif date > today + datetime.timedelta(days=1):  # another time zone's
        yield f"the changelog dates {version} in the future"
    if not said(body):
        yield f"the changelog says nothing of {version}"


def check(root, tag, chosen, today):
    version = tag[1:] if tag.startswith("v") else tag
    form = RELEASE + (rf"(-rc\.{NUMBER})?" if chosen["candidates"] else "")
    if not tag.startswith("v") or not re.fullmatch(form, version):
        yield f"{tag} is no tag of a release"
    sources, known, least = Sources(chosen["sources"]), {}, {}
    if chosen["crates"] or chosen["programs"]:
        found, top = metadata(root / chosen["workspace"])
        yield from crates(found, chosen, version, sources)
        if (top / "Cargo.lock").is_file():
            lock = (top / "Cargo.lock").read_text(encoding="utf-8")
            yield from accounted(lock, found)
            yield from locked(lock, set(found), sources)
        else:
            yield "there is no Cargo.lock, which alone shows what a `[patch]` takes from elsewhere"
        for name in chosen["crates"]:
            if name in found:
                known[name] = set(found[name]["features"])
                if found[name].get("rust_version"):
                    least.setdefault("Rust", set()).add(found[name]["rust_version"])
        for name in chosen["programs"]:
            if name in found:
                known[name] = set(found[name]["features"])
    yield from packages(root, chosen["packages"], version, sources)
    for file in chosen["packages"]:
        package = json.loads((root / file).read_text(encoding="utf-8"))
        known[package.get("name", file)] = None
        # A package for one platform is not what a person installs.
        if not package.get("os"):
            asked = re.findall(r"(?:>=|\^|~)\s*(\d+(?:\.\d+)*)", package.get("engines", {}).get("node", ""))
            least.setdefault("Node.js", set()).update(asked)
    every = projects(root, chosen["python"])
    yield from python(every, chosen, version, sources)
    for project in every.values():
        known[project["name"]] = None
        asked = re.findall(r">=\s*(\d+(?:\.\d+)*)", project.get("requires-python", ""))
        least.setdefault("Python", set()).update(asked)
    yield from sources.unused()
    yield from documents(root, chosen["documents"], known, least, version)
    yield from changes((root / "CHANGELOG.md").read_text(encoding="utf-8"), version, today)


def main(arguments):
    here = pathlib.Path(__file__).resolve()
    root = here.parents[2]
    try:
        if len(arguments) == 2 and arguments[0] == "--notes":
            changelog = (root / "CHANGELOG.md").read_text(encoding="utf-8")
            version = arguments[1].removeprefix("v")
            body = [body for name, _, body in sections(changelog) if name == version]
            if not body or not said(body[0]):
                raise ValueError(f"the changelog says nothing of {version}")
            print(body[0])
            return 0
        if len(arguments) != 1 or arguments[0].startswith("-"):
            print(__doc__, file=sys.stderr)
            return 2
        wrong = list(check(root, arguments[0], settings(here.with_name("release.json")),
                           datetime.date.today()))
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 2
    for why in wrong:
        print(why, file=sys.stderr)
    if not wrong:
        print(f"{arguments[0]} may be released")
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
