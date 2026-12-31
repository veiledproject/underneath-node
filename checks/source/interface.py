#!/usr/bin/env python3
"""The interface of a library, as the bindings to other languages follow it:
written and checked in the library, and held against what a binding decided.

    python3 checks/source/interface.py library [--write] [RUSTDOC.json]...
    python3 checks/source/interface.py rustdoc [TARGET]
    python3 checks/source/interface.py changes OLD NEW
    python3 checks/source/interface.py binding COVERAGE INTERFACE [--names FILE...]
    python3 checks/source/interface.py binding COVERAGE INTERFACE --accept ITEM...

THE LIBRARY, a crate, has interface.json beside its Cargo.toml and in its
package: every public item, with its group, its signature, its systems and a
digest. `library` fails unless the file is what the code of this system makes of
it. `--write` writes it, which needs every system: those with a target in the
settings are built here, and of any other a file is given that `rustdoc` made
there. `rustdoc` prints where that file is. checks/source/interface.json has the
library's own part:

    {
      "manifest": "Cargo.toml",
      "features": ["extra"],
      "systems": {"linux": "x86_64-unknown-linux-gnu", "macos": null},
      "marks": {"takes_session": "&Session"},
      "leave_out": ["poll_*", "into_std"],
      "traits": ["FromStr", "Display", "Default"],
      "reexports": ["example-macros"],
      "others": ["tokio"],
      "groups": [
        {"id": "session", "summary": "A session.", "items": ["Session", "Session::*"]},
        {"id": "runtime", "summary": "Running async Rust.", "rust_only": true, "items": ["rt::*"]},
        {"id": "extra", "summary": "More.", "feature": "extra", "items": ["extra"]}
      ],
      "revisions": {"Session::new": 2}
    }

`marks` are parameters that say something of a function, such as that it takes the
session, and `leave_out` are methods that only the library's language needs. An
item of another crate is listed where the crate is in `reexports`, and is that
crate's own matter where it is in `others`; any other fails.

Every item is in one group, that of the closest pattern, and every pattern matches
one. A group that is `rust_only` is of no use to another language. An item whose
behaviour changed though its signature did not gets a higher revision, and with it
another digest, so that each binding looks at it again.

A BINDING has a file of its own, COVERAGE:

    {
      "format": 1,
      "groups": {"session": {"offered": ["Session"]}, "tun": {"omitted": "why"}},
      "items": {"Session::new": {"offered": "new Session()", "digest": "…"}}
    }

INTERFACE is the interface.json that the library's package holds, or
`crate:NAME:MANIFEST` for the one in the crate NAME that Cargo has for the
manifest. Each group that is not the library's language's own is offered, omitted
or planned, and so is each item of a group that is not omitted. An item's
entry has the digest that it had when a person decided on it. The check fails
where the library has added, changed or removed one since. `--accept` writes the
present digest of the items named, once their entries say what was decided;
there is no way to accept all at once.

With --names, what is offered must be in the binding too. Each FILE is one that has
the binding's own names: its declarations, or a report made of them. A name in the
text of `offered` that no file has fails: a word with a capital or `_` inside, one in
quotes, one called with `(`, or one after a `.`.

`changes` lists what was added, removed and changed between two files, for a
changelog or before a binding moves to a new version.
"""

import json
import os
import pathlib
import re
import subprocess
import sys

DECISIONS = ("offered", "omitted", "planned")
# The name of the system that this machine runs.
HERE = {"darwin": "macos", "win32": "windows"}.get(sys.platform, sys.platform)


class Refused(Exception):
    pass


def once(pairs):
    """Reads an object of JSON, where a key that comes twice would hide one."""
    found = {}
    for key, value in pairs:
        if key in found:
            raise ValueError(f"{key} is there twice")
        found[key] = value
    return found


def read(path):
    try:
        found = json.loads(pathlib.Path(path).read_text(encoding="utf-8"), object_pairs_hook=once)
    except (OSError, ValueError) as error:
        raise Refused(f"{path}: {error}") from error
    if not isinstance(found, dict) or found.get("format") != 1:
        raise Refused(f"{path} has a format that this check does not know")
    return found


def in_crate(where):
    _, name, manifest = where.split(":", 2)
    ran = subprocess.run(
        [os.environ.get("CARGO", "cargo"), "metadata", "--format-version=1", "--locked",
         "--manifest-path", manifest], capture_output=True, text=True, encoding="utf-8")
    if ran.returncode:
        raise Refused(f"cargo metadata failed: {ran.stderr.strip()}")
    found = [p for p in json.loads(ran.stdout)["packages"] if p["name"] == name]
    if len(found) != 1:
        raise Refused(f"{manifest} builds on {len(found)} versions of {name}")
    return pathlib.Path(found[0]["manifest_path"]).with_name("interface.json")


NAME = re.compile(r"""(?P<quoted>'[^'\s\\]+'|"[^"\s\\]+")|(?P<after>\.)?(?P<word>[^\W\d]\w*)(?=(?P<then>[(*.]?))""")


def unnamed(coverage, texts):
    """Yields each name that an entry says is offered, and that no text has."""
    has = set(re.findall(r"\w+", "\n".join(texts)))
    for kind in "groups", "items":
        for path, entry in coverage.get(kind, {}).items():
            offered = entry.get("offered", []) if isinstance(entry, dict) else []
            for text in offered if isinstance(offered, list) else [offered]:
                for one in NAME.finditer(text if isinstance(text, str) else ""):
                    word = one["word"] or one["quoted"][1:-1]
                    inside = re.search(r"[A-Z_]", word[1:])
                    if not (one["quoted"] or one["after"] or one["then"] == "(" or inside):
                        continue
                    # `aSession.close()` names a value of the reader's own, not of the binding.
                    if one["then"] == "." and not one["after"] and word[0].islower():
                        continue
                    for part in re.findall(r"\w+", word):
                        # `ERR_*` is every name that begins so.
                        begins = one["then"] == "*" and any(name.startswith(part) for name in has)
                        if part not in has and not begins:
                            yield f"{path} is offered by `{text}`, and the binding has no {part}"


def undecided(entry, group):
    """Returns what is wrong with a decision, or None."""
    made = [name for name in DECISIONS if name in entry] if isinstance(entry, dict) else []
    if len(made) != 1:
        return "is not exactly one of offered, omitted and planned"
    more = sorted(set(entry) - set(made) - (set() if group else {"digest"}))
    if more:
        return f"has an unknown key: {', '.join(more)}"
    value = entry[made[0]]
    listed = group and made[0] == "offered"
    if listed and not isinstance(value, list):
        return "has `offered` that is no list"
    texts = value if listed else [value]
    if texts and all(isinstance(text, str) and text.strip() for text in texts):
        return None
    return "says nothing"


def malformed(interface):
    """Yields what is wrong with a library's file by itself."""
    if not interface["items"]:
        yield "the library's interface has no item"
    declared, seen = {group["id"] for group in interface["groups"]}, set()
    for item in interface["items"]:
        if item["group"] not in declared:
            yield f"the interface has {item['path']} in {item['group']}, which is no group of it"
        if item["path"] in seen:
            yield f"the interface has {item['path']} twice"
        seen.add(item["path"])


def bound(interface):
    return {group["id"] for group in interface["groups"] if not group.get("rust_only")}


def wanted(interface, coverage, item):
    """Returns whether an item needs an entry."""
    group = coverage["groups"].get(item["group"])
    return item["group"] in bound(interface) and group is not None and "omitted" not in group


def problems(interface, coverage):
    groups, entries = coverage["groups"], coverage.get("items", {})
    yield from malformed(interface)
    items = {item["path"]: item for item in interface["items"]}
    for name in sorted(bound(interface) | set(groups)):
        if name not in groups:
            yield f"the library's group {name} has no entry"
        elif name not in bound(interface):
            yield f"the group {name} is none of the library's for a binding"
        elif undecided(groups[name], True):
            yield f"the entry of the group {name} {undecided(groups[name], True)}"
    for path, item in items.items():
        if path not in entries:
            if wanted(interface, coverage, item):
                yield f"the library added {path}, in {item['group']}: it has no entry"
        elif item["group"] in bound(interface) and item["group"] not in groups:
            continue  # the group is reported
        elif not wanted(interface, coverage, item):
            yield f"{path} needs no entry, since its group {item['group']} is left out"
        else:
            entry = entries[path]
            if undecided(entry, False):
                yield f"the entry of {path} {undecided(entry, False)}"
            elif "digest" not in entry:
                yield f"the entry of {path} has no digest: see --accept"
            elif entry["digest"] != item["digest"]:
                yield (f"the library changed {path}: its digest is {item['digest']}, and "
                       f"{entry['digest']} was decided on")
    for path in entries:
        if path not in items:
            yield f"the library removed {path}, which still has an entry"


def accept(text, interface, coverage, paths):
    """Returns the text of the coverage with the present digest of each item, and
    nothing else changed. It takes all of them or none."""
    items = {item["path"]: item for item in interface["items"]}
    entries, refused = coverage.get("items", {}), []
    for path in paths:
        if path not in items:
            refused.append(f"the library has no {path}")
        elif not wanted(interface, coverage, items[path]):
            refused.append(f"{path} needs no entry")
        elif path not in entries:
            refused.append(f"{path} has no entry: write what was decided first")
        elif undecided(entries[path], False):
            refused.append(f"the entry of {path} {undecided(entries[path], False)}")
    if refused or not paths:
        raise Refused("nothing was accepted: " + ("; ".join(refused) or "no item is named"))
    for path in paths:
        digest = json.dumps(items[path]["digest"])
        start = re.search(re.escape(json.dumps(path, ensure_ascii=False)) + r"\s*:\s*\{",
                          text[text.index('"items"'):])
        if start is None:
            raise Refused(f"nothing was accepted: the entry of {path} is written in another way")
        at = text.index('"items"') + start.end() - 1
        _, length = json.JSONDecoder().raw_decode(text[at:])
        entry = text[at:at + length]
        if "digest" in entries[path]:
            changed = re.sub(r'("digest"\s*:\s*)"[^"]*"', lambda m: m[1] + digest, entry)
        else:
            inner = entry[:-1].rstrip()
            before = re.search(r"\{(\s*)", entry)[1]
            changed = f'{inner},{before or " "}"digest": {digest}{entry[len(inner):]}'
        text = text[:at] + changed + text[at + length:]
        if json.loads(text)["items"][path] != {**entries[path], "digest": items[path]["digest"]}:
            raise Refused(f"nothing was accepted: the entry of {path} is written in another way")
    return text


# The library's side: what rustdoc says of a crate, as the file.

SETTINGS = pathlib.Path("checks/source/interface.json")
KEYS = {"manifest": str, "features": list, "systems": dict, "marks": dict, "leave_out": list, "traits": list,
        "reexports": list, "groups": list, "others": list, "revisions": dict}
GROUP = {"id": str, "summary": str, "rust_only": bool, "feature": str, "items": list}
WRITTEN = {"path", "group", "kind", "signature", "traits", "systems", "revision", "digest"}


def shaped(value, keys, needed, where):
    """Fails for a key that is unknown, missing or of another kind."""
    if not isinstance(value, dict):
        raise Refused(f"{where} is no object")
    for key, held in value.items():
        if key not in keys:
            raise Refused(f"{where}: unknown {key}")
        if not isinstance(held, keys[key]):
            raise Refused(f"{where}: {key} is no {keys[key].__name__}")
    for key in needed:
        if not value.get(key):
            raise Refused(f"{where}: no {key}")


def settings():
    try:
        found = json.loads(SETTINGS.read_text(encoding="utf-8"), object_pairs_hook=once)
    except (OSError, ValueError) as error:
        raise Refused(f"{SETTINGS}: {error}") from error
    shaped(found, KEYS, ("systems", "groups"), str(SETTINGS))
    for number, group in enumerate(found["groups"], 1):
        shaped(group, GROUP, ("id", "summary", "items"), f"{SETTINGS}: group {number}")
    if WRITTEN & set(found.get("marks", {})):
        raise Refused(f"{SETTINGS}: a mark has the name of another field")
    for path, revision in found.get("revisions", {}).items():
        if not isinstance(revision, int) or revision < 2:
            raise Refused(f"{SETTINGS}: the revision of {path} is no number above 1")
    return found


def cargo(*arguments, **more):
    ran = subprocess.run([os.environ.get("CARGO", "cargo"), *arguments], capture_output=True, text=True,
                         encoding="utf-8", **more)
    if ran.returncode:
        raise Refused(f"cargo {arguments[0]} failed:\n{ran.stderr.strip()}")
    return ran.stdout


def package(chosen):
    """Returns the name of the crate's library, its manifest, and Cargo's folder."""
    manifest = pathlib.Path(chosen.get("manifest", "Cargo.toml")).resolve()
    found = json.loads(cargo("metadata", "--format-version=1", "--no-deps", "--manifest-path", str(manifest)))
    for one in found["packages"]:
        if pathlib.Path(one["manifest_path"]).resolve() == manifest:
            for target in one["targets"]:
                if set(target["kind"]) & {"lib", "rlib", "proc-macro"}:
                    return one["name"], target["name"].replace("-", "_"), manifest, found["target_directory"]
    raise Refused(f"{manifest} is no crate with a library")


def rustdoc(chosen, target):
    """Has rustdoc describe the crate for a target, or this machine, and returns the file."""
    _, library, manifest, folder = package(chosen)
    # Apart from the documentation that people read.
    folder = pathlib.Path(folder) / "interface"
    environment = {name: value for name, value in os.environ.items() if name != "RUSTDOCFLAGS"}
    cargo("rustdoc", "--manifest-path", str(manifest), "--lib", "--locked",
          "--features", ",".join(chosen.get("features", [])), *(["--target", target] if target else []),
          "--", "-Z", "unstable-options", "--output-format", "json",
          env={**environment, "RUSTC_BOOTSTRAP": "1", "CARGO_TARGET_DIR": str(folder)})
    return folder / (target or "") / "doc" / f"{library}.json"


def tagged(value):
    """Returns the kind and the content of one of rustdoc's values with a kind."""
    if isinstance(value, str):
        return value, None
    if not isinstance(value, dict) or len(value) != 1:
        raise Refused(f"rustdoc has a form that this check does not know: {json.dumps(value)[:200]}")
    return next(iter(value.items()))


def uses(value, name, projected):
    """Returns how often the parameter `name` stands in some of rustdoc's values. `projected`
    says whether `name::Item` counts."""
    if isinstance(value, dict):
        if value.get("generic") == name:
            return 1
        return sum(uses(one, name, projected) for key, one in value.items()
                   if projected or key != "self_type" or one != {"generic": name})
    return sum(uses(one, name, projected) for one in value) if isinstance(value, (list, tuple)) else 0


class Crate:
    """Reads the items of a crate from what rustdoc says of it."""

    def __init__(self, doc, chosen):
        self.doc, self.index = doc, doc["index"]
        self.marks = chosen.get("marks", {})
        self.leave_out, self.traits = chosen.get("leave_out", []), chosen.get("traits", [])
        self.companions = {name.replace("-", "_") for name in chosen.get("reexports", [])}
        self.others = {name.replace("-", "_") for name in chosen.get("others", [])}
        self.found, self.walked, self.used = {}, set(), set()
        self.own = None
        # The bounds of a function's own parameters, each written where it is used.
        self.given = {}

    def item(self, id_):
        return self.index.get(str(id_))

    def present(self, ids):
        return [item for item in map(self.item, ids) if item is not None]

    # Types, as a person would write them, without lifetimes.

    def type(self, ty):
        if ty is None:
            return "()"
        kind, value = tagged(ty)
        if kind == "resolved_path":
            return self.path(value)
        if kind == "generic":
            if value in self.given:
                # Within its own bounds it has its name alone.
                held = self.given.pop(value)
                written = " + ".join(filter(None, map(self.bounds, held)))
                self.given[value] = held
                return f"impl {written}" if written else value
            return self.own if value == "Self" and self.own else value
        if kind == "primitive":
            return value
        if kind == "borrowed_ref":
            return f"&{'mut ' if value['is_mutable'] else ''}{self.type(value['type'])}"
        if kind == "raw_pointer":
            return f"*{'mut' if value['is_mutable'] else 'const'} {self.type(value['type'])}"
        if kind == "tuple":
            return f"({', '.join(map(self.type, value))})"
        if kind == "slice":
            return f"[{self.type(value)}]"
        if kind == "array":
            return f"[{self.type(value['type'])}; {value['len']}]"
        if kind == "impl_trait":
            return f"impl {self.bounds(value)}"
        if kind == "dyn_trait":
            return "dyn " + " + ".join(self.path(one["trait"]) for one in value["traits"])
        if kind == "qualified_path":
            of = value["self_type"].get("generic")
            # `F::Output` is written so, with what `F` is bound to at its own place.
            of = of if of in self.given else self.type(value["self_type"])
            # rustdoc gives a trait's own associated type a trait without a name.
            if value["trait"] and value["trait"]["path"]:
                of = f"<{of} as {self.path(value['trait'])}>"
            return f"{of}::{value['name']}"
        if kind == "function_pointer":
            given = ", ".join(self.type(one) for _, one in value["sig"]["inputs"])
            words = "".join(word for flag, word in WORDS if value["header"][flag])
            return f"{words}fn({given}) -> {self.type(value['sig']['output'])}"
        if kind == "infer":
            return "_"
        raise Refused(f"rustdoc has a type that this check does not know: {kind}")

    def path(self, path):
        last = path["path"].rsplit("::", 1)[-1]
        return (self.own if last == "Self" and self.own else last) + self.arguments(path["args"])

    def arguments(self, given):
        if given is None:
            return ""
        kind, held = tagged(given)
        if kind == "parenthesized":
            output = self.type(held["output"]) if held["output"] else ""
            # Without them, a `+` after it could be a bound of the output or of the function.
            output = f"({output})" if re.match(r"(&(mut )?|\*(const|mut) )*(impl|dyn) ", output) else output
            output = f" -> {output}" if output else ""
            return f"({', '.join(map(self.type, held['inputs']))}){output}"
        if kind != "angle_bracketed":
            raise Refused(f"rustdoc has arguments that this check does not know: {kind}")
        parts = []
        for one in held["args"]:
            of, value = tagged(one)
            if of == "type":
                parts.append(self.type(value))
            elif of == "const":
                parts.append(value["value"] or value["expr"])
        for one in held["constraints"]:
            of, value = tagged(one["binding"])
            if of == "constraint":
                parts.append(f"{one['name']}: {self.bounds(value)}")
            elif "type" in value:
                parts.append(f"{one['name']} = {self.type(value['type'])}")
        return f"<{', '.join(parts)}>" if parts else ""

    def bounds(self, bounds):
        """Writes bounds in order of their names, without lifetimes."""
        written = []
        for bound in bounds:
            kind, one = tagged(bound)
            if kind == "trait_bound":
                written.append(("?" if one["modifier"] == "maybe" else "") + self.path(one["trait"]))
        return " + ".join(sorted(written))

    def generics(self, function):
        """Notes the bounds of each parameter that stands in one place, among the arguments,
        which are written there as `impl …`, since `T: A` and `impl A` are one. Returns the
        others as they are declared, since a caller chooses them or they tie two places
        together, and what else has bounds, such as `T::Item`."""
        self.given, generics, sig = {}, function["generics"], function["sig"]
        arguments = [ty for _, ty in sig["inputs"]]
        bounds, others = {}, []
        for one in generics["params"]:
            kind, value = tagged(one["kind"])
            if kind == "type" and not value.get("is_synthetic"):
                bounds[one["name"]] = [value["bounds"]]
        for one in generics["where_predicates"]:
            kind, value = tagged(one)
            if kind != "bound_predicate":
                continue
            of, name = tagged(value["type"])
            if of == "generic" and name in bounds:
                bounds[name].append(value["bounds"])
            else:
                others.append((value["type"], value["bounds"]))
        for name, held in bounds.items():
            # What stands within its own bounds can only be itself.
            within = [arguments, others, *(more for of, more in bounds.items() if of != name)]
            # `T::Item` says whose it is where no other parameter has a name.
            if uses(within, name, len(bounds) > 1) == 1 and not uses(sig["output"], name, len(bounds) > 1):
                self.given[name] = held
        declared = []
        for one in generics["params"]:
            name, (kind, value) = one["name"], tagged(one["kind"])
            if name in bounds and name not in self.given:
                written = " + ".join(filter(None, map(self.bounds, bounds[name])))
                declared.append(f"{name}: {written}" if written else name)
            elif kind == "const" and not re.search(rf"\b{re.escape(name)}\b", json.dumps([sig, others, list(bounds.values())])):
                declared.append(f"const {name}: {self.type(value['type'])}")
        # A trait asks for `Self: Sized` where only Rust can call it.
        written = [(self.type(ty), self.bounds(bounds)) for ty, bounds in others if ty != {"generic": "Self"}]
        return declared, sorted(f"{ty}: {bounds}" for ty, bounds in written if bounds)

    def signature(self, item, own):
        """Returns a function as written, and which marks it has. A marked parameter comes first,
        or after `self`, and is told by its mark alone."""
        outer, self.own = self.own, own
        function = item["inner"]["function"]
        (declared, others), inputs = self.generics(function), []

        def whole(ty):
            """Returns a parameter without bounds as `impl `, and any other type as it is."""
            written = self.type(ty)
            return "impl " if ty == {"generic": written} and written in self.given else written

        for name, ty in function["sig"]["inputs"]:
            written = self.type(ty)
            if name == "self":
                self.own = None
                written = {"Self": "self", "&Self": "&self", "&mut Self": "&mut self"}.get(
                    self.type(ty), f"self: {self.type(ty)}")
                self.own = own
                inputs.append(written)
            else:
                inputs.append(whole(ty))
        output = whole(function["sig"]["output"])
        self.own, self.given = outer, {}
        first = 1 if inputs and inputs[0].endswith("self") else 0
        has = {}
        for mark, ty in self.marks.items():
            has[mark] = inputs[first:first + 1] == [ty]
            if has[mark]:
                del inputs[first]
        words = "#[deprecated] " if item["deprecation"] else ""
        words += "".join(word for flag, word in WORDS if function["header"][flag])
        words += f"fn<{', '.join(declared)}>" if declared else "fn"
        return f"{words}({', '.join(inputs)}) -> {output}{' where ' if others else ''}{', '.join(others)}", has

    # Items.

    def add(self, path, kind, signature="", marks=None):
        if path in self.found:
            raise Refused(f"{path} is two items on one system, and the file has one for each path")
        self.found[path] = {"kind": kind, "signature": signature,
                            "marks": {mark: bool(marks and marks[mark]) for mark in self.marks}, "traits": set()}

    def fields(self, ids):
        return ", ".join(f"{one['name']}: {self.type(one['inner']['struct_field'])}" for one in self.present(ids))

    def tuple(self, ids):
        held = [self.item(id_) if id_ is not None else None for id_ in ids]
        return ", ".join(self.type(one["inner"]["struct_field"]) if one else "_" for one in held)

    def shape(self, kind, inner):
        if kind != "struct":
            return kind
        form, held = tagged(inner["kind"])
        if form == "tuple":
            return f"struct ({self.tuple(held)})"
        if form == "plain":
            return f"struct {{{self.fields(held['fields'])}}}"
        return f"struct, {form}"

    def variant(self, item):
        form, held = tagged(item["inner"]["variant"]["kind"])
        if form == "tuple":
            return f"({self.tuple(held)})"
        if form == "struct":
            return f"{{{self.fields(held['fields'])}{', ..' if held['has_stripped_fields'] else ''}}}"
        return ""

    def left_out(self, name):
        for pattern in self.leave_out:
            if name == pattern or (pattern.endswith("*") and name.startswith(pattern[:-1])):
                self.used.add(pattern)
                return True
        return False

    def is_for(self, ty, item):
        """Whether an implementation is for the type or a reference to it: rustdoc also lists those
        that only name it."""
        kind, value = tagged(ty)
        return self.is_for(value["type"], item) if kind == "borrowed_ref" else (
            kind == "resolved_path" and value["id"] == item["id"])

    def type_items(self, path, kind, item):
        inner = item["inner"][kind]
        self.own = path.rsplit("::", 1)[-1]
        self.add(path, kind, self.shape(kind, inner))
        for one in self.present(inner["impls"]):
            one = one["inner"]["impl"]
            if one["blanket_impl"] is not None or not self.is_for(one["for"], item):
                continue
            if one["trait"] is not None:
                if one["trait"]["path"].rsplit("::", 1)[-1] not in self.traits or one["is_negative"]:
                    continue
                self.used.add(one["trait"]["path"].rsplit("::", 1)[-1])
                written = f"impl {self.path(one['trait'])} for {self.type(one['for'])}"
                types = [f"type {held['name']} = {self.type(held['inner']['assoc_type']['type'])}"
                         for held in self.present(one["items"]) if "assoc_type" in held["inner"]]
                self.found[path]["traits"].add(written + (f" {{ {'; '.join(types)} }}" if types else ""))
                continue
            for held in self.present(one["items"]):
                if held["visibility"] != "public":
                    continue
                form, value = tagged(held["inner"])
                if form == "assoc_const":
                    self.add(f"{path}::{held['name']}", "const", self.type(value["type"]))
                elif form == "function" and not self.left_out(held["name"]):
                    self.add(f"{path}::{held['name']}", "fn", *self.signature(held, item["name"]))
        for one in self.present(inner.get("variants", [])):
            self.add(f"{path}::{one['name']}", "variant", self.variant(one))
        self.own = None

    def trait_items(self, path, inner):
        self.add(path, "trait")
        for one in self.present(inner["items"]):
            form, value = tagged(one["inner"])
            if form == "function":
                self.add(f"{path}::{one['name']}", "fn", *self.signature(one, None))
            elif form == "assoc_type":
                self.add(f"{path}::{one['name']}", "type", self.bounds(value["bounds"]))
            elif form == "assoc_const":
                self.add(f"{path}::{one['name']}", "const", self.type(value["type"]))

    def reexport(self, path, use):
        """Notes an item of another crate: one of the library's own, or one whose items are its
        own matter."""
        known = self.doc["paths"].get(str(use["id"]))
        source = use["source"] or ("::".join(known["path"]) if known else "")
        crate = source.split("::")[0]
        if crate in self.others:
            self.used.add(crate)
        elif crate not in self.companions and crate not in ("std", "core", "alloc"):
            raise Refused(f"{path} is {source}, of another crate: name {crate or '?'} in reexports or others in {SETTINGS}")
        elif crate in self.companions:
            if use["is_glob"]:
                raise Refused(f"{source}::* is given on whole: rustdoc does not say what is in it")
            self.used.add(crate)
            self.add(path, "re-export", source)

    def walk(self, module, prefix="", within=()):
        """Notes the items of a module, once for each path that it is given on by. One that
        gives on what it is in would have no end, and is left there."""
        if module["id"] in within or (module["id"], prefix) in self.walked:
            return
        self.walked.add((module["id"], prefix))
        within = (*within, module["id"])
        for item in self.present(module["inner"]["module"]["items"]):
            kind, inner = tagged(item["inner"])
            if item["visibility"] != "public":
                continue
            path = prefix + (inner["name"] if kind == "use" else item["name"] or "")
            if kind == "use":
                target = self.item(inner["id"])
                if target is None:
                    self.reexport(path, inner)
                    continue
                if inner["is_glob"]:
                    if "module" in target["inner"]:
                        self.walk(target, prefix, within)
                    else:
                        raise Refused(f"{inner['source']}::*: only a module is read as a whole")
                    continue
                item, (kind, inner) = target, tagged(target["inner"])
            if kind == "module":
                self.add(path, "module")
                self.walk(item, f"{path}::", within)
            elif kind in ("struct", "enum", "union"):
                self.type_items(path, kind, item)
            elif kind == "function":
                self.add(path, "fn", *self.signature(item, None))
            elif kind == "trait":
                self.trait_items(path, inner)
            elif kind == "type_alias":
                self.add(path, "type", self.type(inner["type"]))
            elif kind in ("constant", "static"):
                self.add(path, {"constant": "const"}.get(kind, kind), self.type(inner["type"]))
            elif kind in ("macro", "proc_macro"):
                self.add(path, "macro")
            elif kind not in ("impl", "extern_crate"):
                raise Refused(f"{path} is of a kind that this check does not know: {kind}")


WORDS = (("is_const", "const "), ("is_async", "async "), ("is_unsafe", "unsafe "))
# What a target's name has of each system, the first that fits.
SYSTEMS = (("-android", "android"), ("-linux-", "linux"), ("-apple-darwin", "macos"), ("-apple-ios", "ios"),
           ("-apple-tvos", "tvos"), ("-apple-visionos", "visionos"), ("-windows-", "windows"), ("-freebsd", "freebsd"))


def view(file, chosen):
    """Returns the system that a file of rustdoc's is for, the items on it, and what the settings
    leave out that is there."""
    try:
        doc = json.loads(pathlib.Path(file).read_text(encoding="utf-8"))
        triple = doc["target"]["triple"]
        system = next((name for part, name in SYSTEMS if part in triple), None)
        if system not in chosen["systems"]:
            raise Refused(f"{file} is for {triple}, which is none of the systems in {SETTINGS}")
        crate = Crate(doc, chosen)
        crate.walk(crate.item(doc["root"]))
    except (OSError, ValueError) as error:
        raise Refused(f"{file}: {error}") from error
    except (KeyError, TypeError, AttributeError) as error:
        raise Refused(f"{file}: rustdoc's form (version {doc.get('format_version') if isinstance(doc, dict) else '?'}) "
                      f"is not one that this check knows: {error!r}") from error
    return system, crate.found, crate.used


def held_views(interface, chosen):
    """Returns the items of each system as the file has them."""
    found = {}
    for item in interface["items"]:
        for system in item["systems"]:
            signature = item["signature"]
            found.setdefault(system, {})[item["path"]] = {
                "kind": item["kind"], "traits": set(item["traits"]),
                "signature": signature if isinstance(signature, str) else signature[system],
                "marks": {mark: item.get(mark, False) for mark in chosen.get("marks", {})}}
    return found


def grouped(groups, paths):
    """Returns the group of each path: that of the pattern which fits most closely."""
    found, wrong, used = {}, [], set()
    for path in paths:
        best, names = 0, []
        for group in groups:
            for pattern in group["items"]:
                if pattern == path or (pattern.endswith("::*") and path.startswith(pattern[:-1])):
                    used.add((group["id"], pattern))
                    close = len(path) + 1 if pattern == path else len(pattern) - 1
                    if close > best:
                        best, names = close, []
                    if close == best and group["id"] not in names:
                        names.append(group["id"])
        if len(names) == 1:
            found[path] = names[0]
        else:
            wrong.append(f"{path} is in " + (f"more than one group: {', '.join(names)}" if names else "no group"))
    wrong += [f"{group['id']}: {pattern} matches no item" for group in groups for pattern in group["items"]
              if (group["id"], pattern) not in used]
    ids = [group["id"] for group in groups]
    wrong += [f"two groups are named {name}" for name in sorted({name for name in ids if ids.count(name) > 1})]
    if wrong:
        raise Refused(f"the groups in {SETTINGS} do not fit the interface:\n  " + "\n  ".join(wrong))
    return found


def digest(fields):
    """Tells a change apart, not an attack: 64 bits of FNV-1a over each field and a zero."""
    held = 0xCBF29CE484222325
    for byte in b"".join(field.encode() + b"\0" for field in fields):
        held = (held ^ byte) * 0x100000001B3 % 2**64
    return f"{held:016x}"


def text(value):
    return json.dumps(value, ensure_ascii=False)


def document(name, chosen, views):
    """Writes the file: an item to a line, so that a change shows as one."""
    paths = sorted({path for items in views.values() for path in items})
    groups, revisions = grouped(chosen["groups"], paths), chosen.get("revisions", {})
    if gone := [path for path in revisions if path not in groups]:
        raise Refused(f"revisions in {SETTINGS} has what is no item: {', '.join(gone)}")
    lines = []
    for path in paths:
        forms = {system: views[system][path] for system in sorted(views) if path in views[system]}
        first = next(iter(forms.values()))
        for part in "kind", "marks", "traits":
            if any(form[part] != first[part] for form in forms.values()):
                each = "; ".join(f"{system}: {sorted(form[part]) if part == 'traits' else form[part]}"
                                 for system, form in forms.items())
                raise Refused(f"{path} has other {part} on one system than on another, and the file has one for all: "
                              f"{each}. What was not built now is from the file, so where the code changed on "
                              "every system, --write settles it")
        signatures = {system: form["signature"] for system, form in forms.items()}
        signature = text(first["signature"] if len(set(signatures.values())) == 1 else signatures)
        traits, systems = text(sorted(first["traits"]))[1:-1], text(list(forms))[1:-1]
        revision = str(revisions.get(path, 1))
        marks = {mark: text(has) for mark, has in first["marks"].items()}
        same = digest([first["kind"], groups[path], signature, *marks.values(), traits, systems, revision])
        marked = "".join(f"{text(mark)}: {has}, " for mark, has in marks.items())
        lines.append(f'    {{"path": {text(path)}, "group": {text(groups[path])}, "kind": {text(first["kind"])}, '
                     f'"signature": {signature}, {marked}"traits": [{traits}], "systems": [{systems}], '
                     f'"revision": {revision}, "digest": {text(same)}}}')
    shown = [f'    {{"id": {text(group["id"])}, "rust_only": {text(group.get("rust_only", False))}, '
             f'"feature": {text(group.get("feature"))}, "summary": {text(group["summary"])}}}' for group in chosen["groups"]]
    return (f'{{\n  "format": 1,\n  "crate": {text(name)},\n  "systems": {text(list(chosen["systems"]))},\n'
            '  "groups": [\n' + ",\n".join(shown) + '\n  ],\n  "items": [\n' + ",\n".join(lines) + "\n  ]\n}\n")


def library(files, write):
    chosen = settings()
    name, _, manifest, _ = package(chosen)
    place = manifest.with_name("interface.json")
    given, used = {}, set()

    def take(file):
        system, items, seen = view(file, chosen)
        if system in given:
            raise Refused(f"{file}: {system} is there twice")
        given[system] = items
        used.update(seen)

    for file in files:
        take(file)
    if not files:
        take(rustdoc(chosen, None))
    here = list(given)
    if write:
        for system, target in chosen["systems"].items():
            # One without a target may be this machine's own.
            if system not in given and (target or system == HERE):
                take(rustdoc(chosen, target))
        if missing := [system for system in chosen["systems"] if system not in given]:
            raise Refused(f"nothing was written: give the file that `interface.py rustdoc` makes on {', '.join(missing)}")
        named = [*chosen.get("leave_out", []), *chosen.get("traits", []),
                 *(one.replace("-", "_") for one in [*chosen.get("reexports", []), *chosen.get("others", [])])]
        if idle := [one for one in named if one not in used]:
            raise Refused(f"nothing in the library needs what {SETTINGS} names: {', '.join(idle)}")
        place.write_text(document(name, chosen, given), encoding="utf-8")
        print(f"wrote {place.name}")
        return 0
    held = read(place)
    try:
        wrong, before = list(malformed(held)), held_views(held, chosen)
    except (KeyError, TypeError) as error:
        raise Refused(f"{place.name} has another form: {error!r}") from error
    if wrong:
        raise Refused("\n".join(wrong))
    written = document(name, chosen, {**before, **given})
    committed = place.read_text(encoding="utf-8")
    if written != committed:
        ours, theirs = written.splitlines(), committed.splitlines()
        shown = [f"- {line.strip()}" for line in theirs if line not in ours]
        shown += [f"+ {line.strip()}" for line in ours if line not in theirs]
        print(f"{place.name} is not the interface on {', '.join(here)}:\n  " + "\n  ".join(shown or ["the order differs"])
              + f"\nPut a new item in a group in {SETTINGS}, and raise the revision of one whose behaviour changed. "
              "Then run this with --write.", file=sys.stderr)
        return 1
    # A binding reads it from the package.
    listed = cargo("package", "--list", "--allow-dirty", "--offline", "--manifest-path", str(manifest))
    if place.name not in listed.splitlines():
        print(f"{place.name} is not in the package, where a binding looks for it", file=sys.stderr)
        return 1
    print(f"{place.name} is the interface on {', '.join(here)}, with {len(held['items'])} items")
    return 0


def changes(old, new):
    """Prints what differs between two versions of a library's file."""
    before, after = ({item["path"]: item for item in interface["items"]} for interface in (old, new))
    for path in sorted({*before, *after}):
        one, other = before.get(path), after.get(path)
        if one is None:
            print(f"added    {path}: {other['kind']} {text(other['signature'])}, in {other['group']}")
        elif other is None:
            print(f"removed  {path}: {one['kind']} {text(one['signature'])}, in {one['group']}")
        elif one["digest"] != other["digest"]:
            differs = [f"{key} {text(one.get(key))} is {text(other.get(key))}" for key in other
                       if key != "digest" and one.get(key) != other[key]]
            print(f"changed  {path}: {'; '.join(differs)}")


def find(where):
    return read(in_crate(where) if where.startswith("crate:") else where)


def main(arguments):
    command, more = arguments[:1], arguments[1:]
    options = [one for one in more if one.startswith("-")]
    try:
        if command == ["library"] and options in ([], ["--write"]) and options == more[:len(options)]:
            return library(more[len(options):], bool(options))
        if command == ["rustdoc"] and len(more) < 2 and not options:
            print(rustdoc(settings(), *(more or [None])))
            return 0
        if command == ["changes"] and len(more) == 2:
            try:
                changes(find(more[0]), find(more[1]))
            except (KeyError, TypeError) as error:
                raise Refused(f"a file has another form: {error!r}") from error
            return 0
        if command == ["binding"] and len(more) > 1 and more[2:3] in ([], ["--accept"], ["--names"]):
            return binding(more)
        print(__doc__, file=sys.stderr)
    except (Refused, OSError) as error:
        print(error, file=sys.stderr)
    return 2


def binding(arguments):
    file, where = pathlib.Path(arguments[0]), arguments[1]
    try:
        interface = find(where)
        coverage = read(file)
        if arguments[2:3] == ["--accept"]:
            changed = accept(file.read_text(encoding="utf-8"), interface, coverage, arguments[3:])
            file.write_text(changed, encoding="utf-8")
            coverage = read(file)
        wrong = list(problems(interface, coverage))
        if arguments[2:3] == ["--names"]:
            if not arguments[3:]:
                raise Refused("no file has the names")
            texts = [pathlib.Path(name).read_text(encoding="utf-8") for name in arguments[3:]]
            wrong += dict.fromkeys(unnamed(coverage, texts))
    except (Refused, OSError, UnicodeDecodeError, KeyError, TypeError) as error:
        print(error if isinstance(error, (Refused, OSError, UnicodeDecodeError)) else f"an entry has another form: {error!r}",
              file=sys.stderr)
        return 2
    for kind in "groups", "items":
        for name, entry in coverage.get(kind, {}).items():
            if "planned" in entry:
                print(f"planned: {name}: {entry['planned']}")
    for why in wrong:
        print(why, file=sys.stderr)
    if not wrong:
        print(f"{file.name} accounts for {len(bound(interface))} groups and "
              f"{len(coverage.get('items', {}))} items")
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
