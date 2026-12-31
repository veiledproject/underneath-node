#!/usr/bin/env python3
"""Checks that a program or library runs on every machine it is released for.

    python3 checks/release/linked.py [option]... FILE...

It reads the file itself, of any system and processor: ELF, Mach-O with one
or several processors, and PE. It fails on

- a library that is not the system's own, such as one of Homebrew's or the
  Visual C++ runtime, which only the machine that built it may have;
- a folder to search for libraries, which is one of that machine's;
- with the options below, what they forbid.

    --arch x86_64     it is for this processor, and no other; given more than
                      once, one file holds each of them. The names are aarch64,
                      arm, i686, loongarch64, powerpc64, riscv64, s390x, x86_64
    --static          it needs no library and no loader (Linux)
    --glibc 2.34      it needs no newer glibc
    --macos 11.0      it needs no newer macOS
    --without TEXT    it does not hold this text, such as the home folder of
                      who built it; may be given more than once
    --allow NAME      a library or folder that is there all the same, by its
                      whole name; may be given more than once

A FILE may be a package, for Python (.whl) or npm (.tgz). Each binary in it is
then read, and held to what the package says of itself as well: the wheel's
tag, or `os`, `cpu` and `libc` in `package.json`.

It prints what each file needs, and exits with 1 for a problem and with 2 for
a file that it can't read.
"""

import argparse
import io
import json
import pathlib
import re
import struct
import sys
import tarfile
import zipfile

SYSTEM = {
    # Of glibc and musl, their loaders, and the runtime of GCC.
    "ELF": re.compile(
        r"(lib(c|m|dl|pthread|rt|util|resolv|gcc_s)\.so\.\d+|ld-linux[\w.-]*\.so\.\d"
        r"|ld64\.so\.\d|(libc|ld)[.-]musl-\w+\.so\.1|linux-vdso\.so\.1)"),
    "Mach-O": re.compile(r"/(usr/lib|System/Library)/(?!.*\.\./).+"),
    # With the Universal C runtime by its API sets, which Windows 10 has.
    "PE": re.compile(
        r"(kernel32|ntdll|ktmw32|advapi32|ws2_32|bcrypt|bcryptprimitives|combase|ole32|oleaut32|pdh"
        r"|shell32|user32|gdi32|secur32|crypt32|ncrypt|iphlpapi|userenv|dbghelp|psapi|powrprof"
        r"|shlwapi|rpcrt4|synchronization|setupapi|cfgmgr32|newdev|dnsapi|fwpuclnt|msvcrt"
        r"|winmm|comctl32|comdlg32|dwmapi|uxtheme|imm32|version|wtsapi32|netapi32|mswsock"
        r"|normaliz|propsys|ucrtbase|(api|ext)-ms-win-[\w-]+)\.(dll|drv)", re.I),
}


# The processors by the numbers that each form of file has for them.
ARCHES = {
    "ELF": {3: "i686", 21: "powerpc64", 22: "s390x", 40: "arm", 62: "x86_64", 183: "aarch64",
            243: "riscv64", 258: "loongarch64"},
    "Mach-O": {7: "i686", 0x1000007: "x86_64", 12: "arm", 0x100000C: "aarch64"},
    "PE": {0x14C: "i686", 0x1C4: "arm", 0x8664: "x86_64", 0xAA64: "aarch64"},
}
NAMES = sorted({name for every in ARCHES.values() for name in every.values()})


# The same, by the names that wheels and npm have for them.
CALLED = {"amd64": "x86_64", "x64": "x86_64", "arm64": "aarch64", "armv7l": "arm", "armv6l": "arm",
          "win32": "i686", "ia32": "i686", "ppc64le": "powerpc64", "ppc64": "powerpc64", "loong64": "loongarch64"}
# The older names of a glibc that a wheel needs.
MANYLINUX = {"manylinux1": "2.5", "manylinux2010": "2.12", "manylinux2014": "2.17"}
# What of glibc has a name without a number, by the first version that has it.
ABI = {"GLIBC_ABI_DT_RELR": "2.36"}
MAGIC = (b"\x7fELF", b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf", b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe")


class Unreadable(Exception):
    pass


class Said:
    """What a package says of the machines it is for."""

    def __init__(self, form=None, arches=(), libc=None, glibc=None, macos=None):
        self.form, self.arches, self.libc, self.glibc, self.macos = form, arches, libc, glibc, macos

    def wrong(self, found):
        """Yields where a binary in the package is not for these machines."""
        if self.form and found.form != self.form:
            yield f"is {found.form}, and the package says {self.form}"
            return
        if self.arches and found.arch not in self.arches:
            yield f"is for {found.arch}, and the package says {' and '.join(self.arches)}"
        musl = any("musl" in name or name == "libc.so" for name in [*found.libraries, found.loader or ""])
        if self.libc == "glibc" and musl:
            yield "needs musl, and the package says glibc"
        if self.libc == "musl" and (found.glibc or "libc.so.6" in found.libraries):
            yield "needs glibc, and the package says musl"
        for name, needs, most in (("glibc", found.glibc, self.glibc), ("macOS", found.macos, self.macos)):
            if most and needs and needs > number(most):
                yield f"needs {name} {show(needs)}, and the package says {most}"
        if self.glibc and found.unknown:
            yield f"needs {', '.join(found.unknown)} of glibc, and nothing here says which version has it"


def wheel(name):
    """Returns what the tag of a wheel says, once for each platform in it."""
    parts = pathlib.Path(name).stem.split("-")
    if len(parts) not in (5, 6):
        raise Unreadable("its name is not that of a wheel")
    for tag in parts[-1].split("."):
        if tag == "any":
            yield None
        elif found := re.fullmatch(r"(manylinux1|manylinux20\d\d|manylinux_(\d+)_(\d+))_(\w+)", tag):
            least = MANYLINUX.get(found[1]) or (found[2] and f"{found[2]}.{found[3]}")
            if not least:
                raise Unreadable(f"unknown platform {tag}")
            yield Said("ELF", [CALLED.get(found[4], found[4])], "glibc", least)
        elif found := re.fullmatch(r"musllinux_\d+_\d+_(\w+)", tag):
            yield Said("ELF", [CALLED.get(found[1], found[1])], "musl")
        elif found := re.fullmatch(r"macosx_(\d+)_(\d+)_(\w+)", tag):
            both = ["aarch64", "x86_64"] if found[3] == "universal2" else [CALLED.get(found[3], found[3])]
            yield Said("Mach-O", both, macos=f"{found[1]}.{found[2]}")
        elif found := re.fullmatch(r"win32|win_(\w+)", tag):
            yield Said("PE", [CALLED.get(found[1] or tag, found[1])])
        else:
            raise Unreadable(f"PyPI takes no wheel for the platform {tag}")


def npm(package):
    """Returns the same of a package for npm. One that names no system may hold a
    binary for each, and says nothing of them."""
    forms = {"linux": "ELF", "darwin": "Mach-O", "win32": "PE"}
    systems, libcs = package.get("os", []), package.get("libc", [])
    form = forms.get(systems[0], systems[0]) if len(systems) == 1 else None
    yield Said(form, [CALLED.get(name, name) for name in package.get("cpu", [])],
               libcs[0] if len(libcs) == 1 else None)


def unpacked(file, data):
    """Returns each binary to read, by its name, and what is said of them."""
    try:
        if file.endswith(".whl"):
            with zipfile.ZipFile(io.BytesIO(data)) as packed:
                held = {name: packed.read(name) for name in packed.namelist()}
            said = list(wheel(file))
        elif file.endswith(".tgz"):
            with tarfile.open(fileobj=io.BytesIO(data)) as packed:
                held = {member.name: packed.extractfile(member).read() for member in packed if member.isfile()}
            said = list(npm(json.loads(held["package/package.json"])))
        else:
            return {file: data}, []
    except (tarfile.TarError, zipfile.BadZipFile, KeyError, ValueError, EOFError) as error:
        raise Unreadable(f"no package that can be read ({error!r})") from error
    return {f"{file}: {name}": data for name, data in held.items()
            if data[:4] in MAGIC or data[:2] == b"MZ" and b"\0" in data[:64]}, said


class Binary:
    """What one file needs at run time."""

    def __init__(self, form, machine):
        self.form = form
        self.arch = ARCHES[form].get(machine, f"processor {machine}")
        self.libraries = []
        self.folders = []
        self.loader = None
        self.glibc = None
        self.unknown = []
        self.macos = None


def text(data, at):
    end = data.find(b"\0", at)
    if at >= len(data) or end < 0:
        raise Unreadable("a name lies outside the file")
    return data[at:end].decode("utf-8", "replace")


def number(version):
    return tuple(int(part) for part in version.split("."))


def elf(data):
    if data[4] not in (1, 2) or data[5] not in (1, 2):
        raise Unreadable("an ELF file of no known form")
    wide, order = data[4] == 2, "<" if data[5] == 1 else ">"

    def read(form, at):
        return struct.unpack_from(order + form, data, at)

    word = "Q" if wide else "I"
    headers, = read(word, 0x20 if wide else 0x1C)
    size, count = read("HH", 0x36 if wide else 0x2A)
    if not count or size < (56 if wide else 32):
        raise Unreadable("an ELF file that is no program or library, such as an object file")
    found, loads, dynamic = Binary("ELF", read("H", 0x12)[0]), [], None
    for at in range(headers, headers + size * count, size):
        kind, = read("I", at)
        if wide:
            offset, address, _, length = read("QQQQ", at + 8)
        else:
            offset, address, _, length = read("IIII", at + 4)
        if kind == 1:
            loads.append((address, offset, length))
        elif kind == 2:
            dynamic = offset, length
        elif kind == 3:
            found.loader = text(data, offset)
    if dynamic is None:
        return [found]

    def place(address):
        for start, offset, length in loads:
            if start <= address < start + length:
                return address - start + offset
        raise Unreadable("an address in no part of the file")

    entry, tags = struct.calcsize(order + word * 2), []
    for at in range(dynamic[0], dynamic[0] + dynamic[1], entry):
        tag, value = read(word * 2, at)
        if tag == 0:
            break
        tags.append((tag, value))
    first = dict(reversed(tags))
    named = [value for tag, value in tags if tag == 1]
    if not named and not {15, 29} & set(first):
        return [found]
    strings = place(first[5])
    found.libraries = [text(data, strings + value) for value in named]
    for tag in (15, 29):  # DT_RPATH, DT_RUNPATH
        if tag in first:
            # An empty one among others is the folder that a person is in.
            said = text(data, strings + first[tag])
            found.folders += [folder or "." for folder in said.split(":")] if said else []
    # DT_VERNEED: for each library, the versions of its functions.
    at = place(first[0x6FFFFFFE]) if 0x6FFFFFFE in first else None
    while at is not None:
        _, versions, library, aux, following = read("HHIII", at)
        mark = at + aux
        # On some processors GCC's own library names a version GLIBC_2.0, also where the C
        # library is musl. It says nothing of the glibc that the program needs.
        theirs = text(data, strings + library) == "libgcc_s.so.1"
        for _ in range(0 if theirs else versions):
            _, _, _, name, after = read("IHHII", mark)
            asked = text(data, strings + name)
            of = re.fullmatch(r"GLIBC_(\d+(\.\d+)+)", asked)
            if of or asked in ABI:
                found.glibc = max(found.glibc or (0,), number(of[1] if of else ABI[asked]))
            elif asked.startswith("GLIBC_"):
                found.unknown.append(asked)
            mark += after
        at = at + following if following else None
    return [found]


def macho(data, start=0):
    magic, = struct.unpack_from("<I", data, start)
    if magic not in (0xFEEDFACF, 0xFEEDFACE):
        raise Unreadable("a Mach-O file of no known form")
    found = Binary("Mach-O", struct.unpack_from("<I", data, start + 4)[0])
    count, = struct.unpack_from("<I", data, start + 16)
    at = start + (32 if magic == 0xFEEDFACF else 28)
    for _ in range(count):
        kind, size, value = struct.unpack_from("<III", data, at)
        if size < 8:
            raise Unreadable("a load command without a size")
        # LC_LOAD_DYLIB, LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB,
        # LC_LAZY_LOAD_DYLIB, LC_LOAD_UPWARD_DYLIB
        if kind in (0xC, 0x80000018, 0x8000001F, 0x20, 0x80000023):
            found.libraries.append(text(data, at + value))
        elif kind == 0x8000001C:  # LC_RPATH
            found.folders.append(text(data, at + value))
        elif kind == 0x24 or (kind == 0x32 and value == 1):
            # LC_VERSION_MIN_MACOSX, and LC_BUILD_VERSION for macOS
            least = value if kind == 0x24 else struct.unpack_from("<I", data, at + 12)[0]
            found.macos = (least >> 16, least >> 8 & 0xFF)
        at += size
    return found


def universal(data):
    count, = struct.unpack_from(">I", data, 4)
    if not 0 < count < 20:  # a class file of Java begins the same way
        raise Unreadable("no program")
    wide = data[3] == 0xBF
    size = 32 if wide else 20
    return [macho(data, struct.unpack_from(">Q" if wide else ">I", data, 8 + n * size + 8)[0])
            for n in range(count)]


def pe(data):
    header, = struct.unpack_from("<I", data, 0x3C)
    if data[header:header + 4] != b"PE\0\0":
        raise Unreadable("no program of Windows")
    machine, count = struct.unpack_from("<HH", data, header + 4)
    optional = header + 24
    sections = optional + struct.unpack_from("<H", data, header + 20)[0]
    wide = struct.unpack_from("<H", data, optional)[0] == 0x20B
    tables = optional + (112 if wide else 96)

    def place(address):
        for n in range(count):
            size, start, held, offset = struct.unpack_from("<IIII", data, sections + n * 40 + 8)
            if start <= address < start + max(size, held):
                return address - start + offset
        raise Unreadable("an address in no section")

    found = Binary("PE", machine)
    entries, = struct.unpack_from("<I", data, tables - 4)
    # The imports, and those loaded when they are first used.
    for table, size, name in ((1, 20, 12), (13, 32, 4)):
        address = struct.unpack_from("<I", data, tables + table * 8)[0] if table < entries else 0
        at = place(address) if address else None
        while at is not None:
            library, = struct.unpack_from("<I", data, at + name)
            if library == 0:
                break
            found.libraries.append(text(data, place(library)))
            at += size
    return [found]


def binaries(data):
    """Returns what a file needs, once for each processor it holds."""
    try:
        if data[:4] == b"\x7fELF":
            return elf(data)
        if data[:4] in (b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"):
            return universal(data)
        if data[:4] in (b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe"):
            return [macho(data)]
        if data[:2] == b"MZ":
            return pe(data)
    except (struct.error, IndexError, KeyError) as error:
        raise Unreadable(f"cut off or damaged ({error!r})") from error
    raise Unreadable("neither ELF, Mach-O nor PE")


def problems(found, options):
    """Yields why a file is not to be released."""
    outside = [library for library in found.libraries
               if not SYSTEM[found.form].fullmatch(library) and library not in options.allow]
    if outside:
        yield "needs what not every machine has: " + ", ".join(outside)
    # `$ORIGIN`, `@executable_path` and `@loader_path` go with the file.
    own = ("$ORIGIN", "${ORIGIN}", "@executable_path", "@loader_path")
    folders = [folder for folder in found.folders
               if not folder.startswith(own) and folder not in options.allow]
    if folders:
        yield "looks for libraries in " + ", ".join(folders)
    if options.static:
        if found.form != "ELF":
            yield f"is {found.form}, and only a file of Linux can be static"
        elif found.libraries or found.loader:
            yield "is not static: it needs " + ", ".join(
                [*found.libraries, *([found.loader] if found.loader else [])])
    if options.glibc and found.glibc and found.glibc > number(options.glibc):
        yield f"needs glibc {show(found.glibc)}, newer than {options.glibc}"
    if options.glibc and found.unknown:
        yield f"needs {', '.join(found.unknown)} of glibc, and nothing here says which version has it"
    if options.macos and found.form == "Mach-O":
        if found.macos is None:
            yield "does not say which macOS it needs"
        elif found.macos > number(options.macos):
            yield f"needs macOS {show(found.macos)}, newer than {options.macos}"


def show(version):
    return ".".join(map(str, version))


def main():
    parser = argparse.ArgumentParser(description="Checks what a program needs at run time.")
    parser.add_argument("--arch", action="append", default=[], choices=NAMES)
    parser.add_argument("--static", action="store_true")
    parser.add_argument("--glibc")
    parser.add_argument("--macos")
    parser.add_argument("--without", action="append", default=[])
    parser.add_argument("--allow", action="append", default=[])
    parser.add_argument("files", nargs="+")
    options = parser.parse_args()
    if "" in options.without:
        parser.error("--without needs a text")
    status = 0
    for file in options.files:
        try:
            with open(file, "rb") as opened:
                data = opened.read()
            held, said = unpacked(file, data)
            read = [(name, data, binaries(data)) for name, data in held.items()]
        except (OSError, Unreadable) as error:
            print(f"{file}: {error}", file=sys.stderr)
            status = 2
            continue
        # A package for one platform holds something for it, and one for any holds nothing.
        whole = []
        if None in said and read:
            whole.append("is for any platform, and holds " + ", ".join(name for name, _, _ in read))
        if not read and any(one and (one.form or one.arches) for one in said):
            whole.append("is for one platform, and holds no binary")
        for why in whole:
            print(f"{file} {why}", file=sys.stderr)
            status = status or 1
        for name, data, every in read:
            status = max(status, judged(name, data, every, [one for one in said if one], options))
    sys.exit(status)


def judged(file, data, every, said, options):
    """Says what one file needs and what is wrong with it, and returns 1 for a problem."""
    wrong = [f"holds the text {held}" for held in options.without if held.encode() in data]
    arches = sorted(found.arch for found in every)
    if options.arch and arches != sorted(options.arch):
        wrong.append(f"is for {' and '.join(arches)}, not {' and '.join(sorted(options.arch))}")
    for found in every:
        needs = ", ".join(found.libraries) or "no library"
        least = [f"glibc {show(found.glibc)}"] if found.glibc else []
        least += [f"macOS {show(found.macos)}"] if found.macos else []
        print(f"{file} ({found.form}, {found.arch}): {'; '.join([needs, *least])}")
        for why in [*problems(found, options), *(why for one in said for why in one.wrong(found))]:
            if why not in wrong:
                wrong.append(why)
    for one in said:
        missing = [arch for arch in one.arches if arch not in arches]
        if missing and set(arches) & set(one.arches):
            wrong.append(f"is not for {' and '.join(missing)}, which the package says")
    for why in wrong:
        print(f"{file} {why}", file=sys.stderr)
    return 1 if wrong else 0


if __name__ == "__main__":
    main()
