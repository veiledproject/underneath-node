#!/usr/bin/env python3
"""Checks that a built package installs with no network, and loads.

    python3 checks/release/installs.py [option]... FILE...

The FILEs are the packages for npm (.tgz) or for Python (.whl, .tar.gz) as they would be
published, all of one kind: the package itself first, then what it needs, such
as the package that holds the binary for this platform. They are installed in a
new folder, from these files alone, with no script of theirs run, and are
loaded there.

A source package for Python (.tar.gz) stands first and alone of its kind. It is read,
then built into a wheel from the FILEs alone, which are then also what builds it, such as
the wheels of its build backend. Its own build runs, as for whoever installs it. Cargo
stays offline: its crates are in the package, or in this machine's or the image's cache.

    --image NAME      in a container of this image, which has no network; else on
                      this machine, with npm or pip kept from asking a registry
    --engines         fails where the package's `engines` leave out the Node.js that
                      it is tried with, of which npm by itself only warns
    --platform NAME   of the container, such as linux/arm64
    --load CODE       what to run in place of importing the package, for one that
                      loads its binary later. It has to print something
    --libc TEXT       the container's C library is this one, such as "2.17" or
                      "musl", so that a newer image proves nothing by accident

It exits with 1 where a step fails and with 2 for what it can't try. What it started ends
with it, also where it is killed.
"""

import argparse
import contextlib
import email
import io
import json
import os
import pathlib
import re
import secrets
import shlex
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile
import zlib

LIMIT = 300
# What both C libraries say of themselves: glibc with a good end, musl without.
LIBC = "(ldd --version 2>&1 || true) | head -n 2 | tr '\\n' ' '"


# Imports what an installed package brought: its folders and files at the top.
BROUGHT = """import importlib.metadata as of
tops = {{str(one).split("/")[0] for one in of.files("{name}") if str(one).endswith((".py", ".so", ".pyd"))}}
names = sorted({{one.split(".")[0] for one in tops if not one.startswith("..")}})
assert names, "it holds nothing to import: say how it is loaded with --load"
"""
# A module of Python's own that has the same name would load in its place.
IMPORTED = """import importlib.util, os, sys
own = os.path.realpath(sys.prefix) + os.sep
for name in names:
    found = importlib.util.find_spec(name)
    places = [] if found is None else [found.origin] if found.has_location else list(found.submodule_search_locations or [])
    if found and not (places and all(os.path.realpath(one).startswith(own) for one in places)):
        sys.exit(f"{name} is not what the package brought, but Python's own: {places or found.origin}")
    print("loaded", importlib.import_module(name).__name__)
"""
# The same for a module of Node.js.
IMPORTED_BY_NODE = """import { builtinModules } from "node:module";
if (builtinModules.includes(NAME)) throw new Error(NAME + " is a module of Node.js, which loads in place of the package");
await import(NAME); console.log("loaded", NAME)"""


class CannotTry(Exception):
    pass


class Faulty(Exception):
    """A package that must not be published so."""


def npm_name(file):
    try:
        with tarfile.open(file) as packed:
            return json.load(packed.extractfile("package/package.json"))["name"]
    except (OSError, tarfile.TarError, KeyError, ValueError) as error:
        raise CannotTry(f"{file} is no package of npm: {error}") from error


def modules(file):
    """Returns what a wheel lets a program import: its folders and files at the top."""
    try:
        with zipfile.ZipFile(file) as packed:
            tops = {name.split("/")[0] for name in packed.namelist()
                    if name.endswith((".py", ".so", ".pyd", ".abi3.so"))}
    except (OSError, zipfile.BadZipFile) as error:
        raise CannotTry(f"{file} is no wheel: {error}") from error
    found = sorted({top.split(".")[0] for top in tops if not top.endswith((".dist-info", ".data"))})
    if not found:
        raise CannotTry(f"{file} holds nothing to import: say how it is loaded with --load")
    return found


def crates_without_lock(top, names, texts):
    """Returns the crates that are built and have no `Cargo.lock`, of the package itself or
    of the workspace that it is in. A lock beside no `Cargo.toml` is of neither."""
    folders = {name.rpartition("/")[0] for name in names if name.endswith("/Cargo.toml")}
    locked = {one for one in folders if f"{one}/Cargo.lock" in names}

    def has_lock(folder):
        return any(folder == one or folder.startswith(one + "/") for one in locked)

    # The build names its crate, or takes the one at these places.
    named = [os.path.normpath(f"{top}/{one}").replace(os.sep, "/") for text in texts
             for one in re.findall(r"""["']((?:[^"'\s]*/)?)Cargo\.toml["']""", text)]
    usual = [one for one in (top, f"{top}/rust", f"{top}/native") if one in folders]
    built = [one for one in named if one in folders] or usual[:1]
    if built:
        return [one for one in built if not has_lock(one)]
    # Which of them is built is not known, so one with a lock is enough.
    return [] if any(map(has_lock, folders)) else sorted(folders)


def source(file):
    """Returns the name and version of a source package, which has to be one that pip,
    a licence check and a packager of a distribution can use."""
    top = file.name[:-len(".tar.gz")]
    try:
        with tarfile.open(file) as packed:
            members = packed.getmembers()
            about = packed.extractfile(f"{top}/PKG-INFO").read().decode("utf-8")
            files = {member.name for member in members if member.isfile()}
            texts = [packed.extractfile(one).read().decode("utf-8")
                     for one in (f"{top}/pyproject.toml", f"{top}/setup.py") if one in files]
    except (OSError, EOFError, zlib.error, tarfile.TarError, KeyError, AttributeError, UnicodeDecodeError) as error:
        raise CannotTry(f"{file} is no source package: {error}") from error
    for member in members:
        parts = member.name.split("/")
        if parts[0] != top or ".." in parts or not (member.isfile() or member.isdir()):
            raise Faulty(f"{member.name} is outside {top}, or no plain file")
    said = email.message_from_string(about)
    name, version = said["Name"], said["Version"]
    # Signs in a name may be written in several ways, and in a version they tell two apart.
    end = f"-{version}".lower()
    if not name or not version or not top.lower().endswith(end) or plain(top[:-len(end)]) != plain(name):
        raise Faulty(f"PKG-INFO says {name} {version}")
    if f"{top}/pyproject.toml" not in files:
        raise Faulty("it has no pyproject.toml, so nothing says how it is built")
    licences = said.get_all("License-File") or []
    if not licences:
        raise Faulty("it names no licence file (`License-File` in PKG-INFO)")
    for licence in licences:
        if f"{top}/{licence}" not in files:
            raise Faulty(f"it lacks its licence file {licence}")
    loose = crates_without_lock(top, files, texts)
    if loose:
        raise Faulty(f"it holds a crate and no Cargo.lock of it, so each build takes other crates: {', '.join(loose)}")
    return name, version


def plain(name):
    """The name of a project in the one form that stands for all."""
    return re.sub(r"[-_.]+", "-", name).lower()


def steps(files, load, windows, engines=False):
    """Returns the commands, each for the new folder, and the last one loads the package."""
    names = [f"packs/{file.name}" for file in files]
    if all(file.suffix == ".tgz" for file in files):
        name = json.dumps(npm_name(files[0]))
        load = load or IMPORTED_BY_NODE.replace("NAME", name)
        return [
            ["npm", "init", "--yes"],
            # What is for other platforms is not among the files, and is optional.
            ["npm", "install", "--offline", "--ignore-scripts", "--omit=optional", "--no-audit",
             "--no-fund", *(["--engine-strict"] if engines else []), *(f"./{name}" for name in names)],
            ["node", "--input-type=module", "--eval", load],
        ]
    if engines:
        raise CannotTry("--engines is for packages of npm: pip holds to a wheel's own `Requires-Python`")
    python = "env/Scripts/python.exe" if windows else "env/bin/python"
    begin = [sys.executable if windows is not None else "python3", "-m", "venv", "env"]
    pip = [python, "-m", "pip"]
    if files[0].name.endswith(".tar.gz") and all(file.suffix == ".whl" for file in files[1:]):
        name, version = source(files[0])
        load = load or BROUGHT.format(name=name) + IMPORTED
        alone = ["--no-index", "--find-links", "packs", "--disable-pip-version-check"]
        return [
            begin,
            [*pip, "wheel", *alone, "--no-deps", "--wheel-dir", "built", names[0]],
            [*pip, "install", *alone, "--find-links", "built", "--only-binary=:all:", f"{name}=={version}"],
            [python, "-I", "-c", load],
        ]
    if all(file.suffix == ".whl" for file in files):
        load = load or f"names = {modules(files[0])}\n{IMPORTED}"
        return [
            begin,
            [*pip, "install", "--no-index", "--only-binary=:all:",
             "--disable-pip-version-check", *names],
            # Without the folder it runs in, which could hold a module of the same name.
            [python, "-I", "-c", load],
        ]
    raise CannotTry("give files of one kind, .tgz or .whl, or a .tar.gz with the wheels it needs")


def end(group):
    """Ends a process with all that it started."""
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(group)], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=False)
    else:
        with contextlib.suppress(OSError):
            os.killpg(group, signal.SIGKILL)


def remove(container):
    """Removes a container, which may be gone already, and returns whether it is."""
    subprocess.run(["docker", "rm", "--force", container], capture_output=True, check=False, timeout=60)
    left = subprocess.run(["docker", "ps", "--all", "--format", "{{.Names}}"], capture_output=True,
                          text=True, check=False, timeout=60)
    return left.returncode == 0 and container not in left.stdout.split()


class Guard:
    """A process of its own that ends what this one started, should this one be killed. It is
    told what there is, a line for each thing, and at the end that nothing is left to do."""

    def __init__(self):
        alone = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
        self.process = subprocess.Popen([sys.executable, "-B", "-I", os.path.abspath(__file__), "--guard"],
                                        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL, **alone)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.tell("done", "")
        self.process.stdin.close()
        self.process.wait()

    def tell(self, kind, what):
        self.process.stdin.write(f"{kind} {what}\n".encode())
        self.process.stdin.flush()


def guard():
    """What the process of `Guard` does."""
    there = []
    for line in sys.stdin:
        kind, _, what = line.rstrip("\n").partition(" ")
        if kind == "done":
            return
        if kind == "over":
            there.remove(("group", what))
        else:
            there.append((kind, what))
    for kind, what in reversed(there):
        if kind == "group":
            end(int(what))
        elif kind == "folder":
            shutil.rmtree(what, ignore_errors=True)
        elif kind == "container":
            # Docker may be about to make it still.
            for _ in range(60):
                if subprocess.run(["docker", "container", "inspect", what], capture_output=True,
                                  check=False).returncode == 0 and remove(what):
                    break
                time.sleep(1)


def run(command, watch, given=None, **more):
    """Runs a command to its end, and returns what it printed and its code. Nothing that it
    started is left."""
    try:
        process = subprocess.Popen(command, stdin=subprocess.DEVNULL if given is None else subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   start_new_session=os.name != "nt", **more)
    except FileNotFoundError as error:
        raise CannotTry(f"{command[0]} is not here") from error
    watch.tell("group", process.pid)
    code = None
    try:
        said, _ = process.communicate(given, timeout=LIMIT)
        code = process.returncode
    except subprocess.TimeoutExpired as error:
        said, code = error.stdout or b"", f"no end within {LIMIT} s"
    finally:
        # Windows finds what a process started only while that is there.
        if os.name != "nt" or process.poll() is None:
            end(process.pid)
        process.stdout.close()
        process.wait(10)
        watch.tell("over", process.pid)
    return said.decode("utf-8", "replace"), code


def here(files, load, engines):
    """Yields each step on this machine, what it printed, and its code."""
    with Guard() as watch, tempfile.TemporaryDirectory() as folder:
        root = pathlib.Path(folder).resolve()
        watch.tell("folder", root)
        for name in ("packs", "tmp"):
            (root / name).mkdir()
        for file in files:
            shutil.copy(file, root / "packs")
        # Nothing of this machine's settings, and no cache that could stand in for a file.
        kept = {name: value for name, value in os.environ.items()
                if not name.upper().startswith(("NPM_CONFIG_", "PIP_", "PYTHON", "NODE_"))}
        kept |= {"npm_config_cache": str(root / "cache"), "npm_config_userconfig": str(root / "npmrc"),
                 "PIP_CONFIG_FILE": os.devnull, "PIP_NO_CACHE_DIR": "1",
                 "CARGO_NET_OFFLINE": "true",
                 **{name: str(root / "tmp") for name in ("TMPDIR", "TEMP", "TMP")}}
        for step in steps(files, load, os.name == "nt", engines):
            program = str(root / step[0]) if step[0].startswith("env/") else shutil.which(step[0])
            if not program:
                raise CannotTry(f"{step[0]} is not here")
            yield step, *run([program, *step[1:]], watch, cwd=root, env=kept)


def contained(files, load, image, platform, engines):
    """Yields the same in a container: the files go in through its input, so nothing is shared."""
    packed = io.BytesIO()
    with tarfile.open(fileobj=packed, mode="w") as tar:
        for file in files:
            tar.add(file, f"packs/{file.name}")
    # What a package prints can't be taken for it.
    mark = f"installs-step-{secrets.token_hex(8)}-"
    script = ["export CARGO_NET_OFFLINE=true", "d=$(mktemp -d)", "cd \"$d\"", "tar xf -", f"echo {mark}libc; {LIBC}; echo"]
    every = steps(files, load, None, engines)
    for number, step in enumerate(every):
        script.append(f"echo {mark}{number}; {shlex.join(step)} </dev/null 2>&1")
    script.append(f"echo {mark}end")
    name = f"installs-{os.getpid()}-{secrets.token_hex(4)}"
    of = ["--platform", platform] if platform else []
    with Guard() as watch:
        watch.tell("container", name)
        code = None
        try:
            said, code = run(["docker", "run", "--rm", "--init", "--interactive", "--name", name, "--pull=never",
                              "--network=none", *of, "--entrypoint=sh", image, "-euc", "\n".join(script)],
                             watch, packed.getvalue())
        finally:
            if not isinstance(code, int) and not remove(name):
                print(f"the container {name} is left: remove it", file=sys.stderr)
    yield from transcript(said.split(mark)[1:], every, code, said)


def transcript(parts, every, code, said):
    """Yields each step of a container, which has to come to every one in turn and to the end."""
    if not parts:
        raise CannotTry(f"the container did not start: {said.strip()}")
    seen = [part.partition("\n")[0].strip() for part in parts]
    due = ["libc", *map(str, range(len(every))), "end"]
    named = [["libc"], *every, every[-1]]
    if seen != due[:len(seen)]:
        raise CannotTry(f"the steps came out of order: {', '.join(seen)}")
    outputs = [part.partition("\n")[2] for part in parts]
    is_done = seen == due
    if is_done:
        outputs.pop()
    for number, output in enumerate(outputs):
        is_last = number == len(outputs) - 1
        yield named[number], output.strip() if number == 0 else output, code if is_last else 0
    if not is_done and not code:
        yield named[len(seen)], "the container ended well before this step was done", "not done"


def main():
    parser = argparse.ArgumentParser(description="Checks that a package installs offline, and loads.")
    parser.add_argument("--image")
    parser.add_argument("--platform")
    parser.add_argument("--load")
    parser.add_argument("--engines", action="store_true")
    parser.add_argument("--libc")
    parser.add_argument("files", nargs="+", type=pathlib.Path)
    options = parser.parse_args()
    if not options.image and (options.platform or options.libc):
        parser.error("--platform and --libc are for a container: give --image")
    said = ""
    try:
        for file in options.files:
            if not file.is_file():
                raise CannotTry(f"{file} is not there")
        if len({file.name for file in options.files}) < len(options.files):
            raise CannotTry("two files have one name")
        ran = (contained(options.files, options.load, options.image, options.platform, options.engines)
               if options.image else here(options.files, options.load, options.engines))
        for step, said, code in ran:
            if step == ["libc"]:
                print(f"the C library: {said}")
                if options.libc and options.libc not in said.replace("(", " ").split():
                    print(f"the image has another C library than {options.libc}", file=sys.stderr)
                    return 1
            if code:
                print(f"{shlex.join(step)}: {code}\n{said.strip()}", file=sys.stderr)
                return 1
    except Faulty as error:
        print(f"{options.files[0].name}: {error}", file=sys.stderr)
        return 1
    except CannotTry as error:
        print(error, file=sys.stderr)
        return 2
    if not said.strip():
        print("it printed nothing when it was loaded", file=sys.stderr)
        return 1
    print(said.strip())
    return 0


if __name__ == "__main__":
    sys.exit(guard() if sys.argv[1:] == ["--guard"] else main())
