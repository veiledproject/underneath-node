#!/usr/bin/env python3
"""Checks that a binding in Python or for Node.js uses nothing of its language that
opens connections, resolves names or starts programs.

    python3 checks/source/modules.py [--list]

Such a thing goes around the library that the binding is for. The check reads every
source file that git knows, but for the folders of tests and examples that lie beside
a `package.json`, `pyproject.toml`, `setup.py` or `setup.cfg`, or at the top, and for
`checks/`, since the checks start git. It knows what is harmless in the
language's own library, and reports the rest: a module, a function of one, a global
such as `fetch`, a package that is not listed, and what is loaded by a name that is put
together as it runs. A line that it can't read fails too, and so does a file of the
project that it does not read: one left out as a test that another loads, a program or
an entry of the package that `package.json` names, and a script that runs when the package
is installed. An import of types alone, as TypeScript has it, loads nothing and passes.

--list prints what it knows as JSON, for a linter that shows the same in an editor.

What is right all the same is in checks/source/modules.json, with its reason. `allow`
names each use by its file, as the check names it, and how many there are; `packages`
the packages that may be loaded, the binding's own included, whose compiled addon may be
the entry of its `package.json`; `tests` further files that ship nothing, by patterns;
`built` each folder that a build writes, with the folder of the source it is built from,
where `package.json` names files that git does not have:

    {"allow": {"src/secure.ts: tls.connect": {"times": 1, "why": "over a stream of the library's"}},
     "packages": {"example-native": "the library itself"},
     "tests": ["src/**/*.test.ts"],
     "built": {"dist/": "src/"}}
"""

import ast
import functools
import json
import pathlib
import posixpath
import re
import subprocess
import sys

# What the languages have that goes around the library, and why. What is in neither
# list is reported too, so a module that a later version adds is no gap.
PYTHON = {
    "asyncio": "its streams, servers and resolver", "asyncore": "sockets", "asynchat": "sockets",
    "socket": "sockets", "_socket": "sockets", "ssl": "sockets", "_ssl": "sockets", "select": "sockets",
    "selectors": "sockets", "socketserver": "listens", "http": "connects and listens",
    "urllib.request": "connects", "urllib.robotparser": "connects", "ftplib": "connects",
    "imaplib": "connects", "poplib": "connects", "smtplib": "connects", "nntplib": "connects",
    "telnetlib": "connects", "xmlrpc": "connects and listens", "wsgiref": "listens",
    "logging.handlers": "connects", "logging.config": "listens, and loads what a file names",
    "webbrowser": "starts a program", "subprocess": "starts programs", "_posixsubprocess": "starts programs",
    "pty": "starts programs", "multiprocessing": "sockets and programs",
    "concurrent.futures.process": "starts programs", "posix": "starts programs", "nt": "starts programs",
    "ctypes": "calls the system", "_ctypes": "calls the system", "uuid": "reads the machine's address",
    "platform": "reads what the machine is", "builtins": "loads by a name", "runpy": "runs a file",
    "pickle": "calls what its text names", "code": "runs a text", "pydoc": "listens",
}
PYTHON_HARMLESS = """
    __future__ _thread abc argparse array ast atexit base64 binascii bisect calendar cmath codecs collections
    concurrent.futures contextvars copy csv dataclasses datetime decimal difflib enum errno faulthandler fnmatch
    fractions functools gc getpass gettext glob gzip hashlib heapq hmac html importlib.metadata importlib.resources
    inspect io ipaddress itertools json keyword linecache locale logging lzma bz2 math mimetypes numbers operator os
    pathlib pprint queue random re reprlib secrets shlex signal stat statistics string struct sys sysconfig
    tempfile textwrap threading time token tokenize tomllib traceback types typing unicodedata urllib urllib.error
    urllib.parse warnings weakref zlib zoneinfo
""".split()
# What may not be used of a module that is harmless besides.
PYTHON_MEMBERS = {
    "os": (r"system|popen|startfile|fork|forkpty|(exec|spawn|posix_spawn)\w*", "starts programs"),
    "sys": (r"modules|meta_path|path_hooks|path|settrace|setprofile|_getframe|_current_frames",
            "gives or loads any module"),
    "typing": (r"sys|re|get_type_hints|evaluate_forward_ref", "gives any module, or runs a text"),
    "concurrent.futures": (r"ProcessPoolExecutor|process", "starts programs"),
    "logging": (r"handlers|config", "connects"),
    "urllib": (r"request|robotparser", "connects"),
}
# What is harmless of a module that is not.
PYTHON_SAFE = {"asyncio": """
    ALL_COMPLETED AbstractEventLoop CancelledError Condition Event FIRST_COMPLETED FIRST_EXCEPTION Future
    InvalidStateError Lock Queue QueueEmpty QueueFull Semaphore BoundedSemaphore Task TaskGroup TimeoutError
    as_completed create_task current_task ensure_future gather get_event_loop get_running_loop
    iscoroutinefunction isfuture run run_coroutine_threadsafe shield sleep timeout timeout_at wait wait_for
    wrap_future
""".split()}
# What an event loop has, which is known by its name alone.
PYTHON_METHODS = """
    connect_accepted_socket create_connection create_datagram_endpoint create_server create_unix_connection
    create_unix_server getaddrinfo gethostbyname getnameinfo sock_accept sock_connect sock_recvfrom sock_sendto
    start_tls subprocess_exec subprocess_shell
""".split()
# What leads from any function or module to the names that it has.
PYTHON_ATTRIBUTES = """
    __builtins__ __globals__ __import__ __loader__ __spec__ __subclasses__ f_builtins f_globals f_locals
""".split()
PYTHON_WORDS = {"exec": "runs a text", "eval": "runs a text", "compile": "makes a text a program",
                "breakpoint": "starts what a variable names",
                "__builtins__": "loads by a name", "__loader__": "loads by a name", "__spec__": "loads by a name",
                **dict.fromkeys(("globals", "locals", "vars"), "gives what is not named here")}
# What takes the name of a member as a text.
PYTHON_TAKERS = ("getattr", "attrgetter", "methodcaller", "__getattribute__")
# Modules that others have as a name of theirs, as `logging.os` is `os`.
PYTHON_WITHIN = re.compile(r"_?(os|sys|socket|subprocess|builtins|importlib|__(dict|builtins|loader|spec|getattribute)__)")
LOADERS = ("__import__", "importlib.import_module", "importlib.__import__")

NODE = {
    "net": "sockets", "tls": "sockets", "dgram": "sockets", "quic": "sockets", "dns": "resolves names",
    "http": "connects and listens", "https": "connects and listens", "http2": "connects and listens",
    "child_process": "starts programs", "cluster": "starts programs", "inspector": "listens",
    "os": "reads what the machine and its networks are", "module": "loads by a name", "vm": "runs a text",
    "worker_threads": "starts a file that is not read here", "repl": "runs a text", "wasi": "runs a program",
}
NODE_HARMLESS = """
    assert async_hooks buffer console constants crypto diagnostics_channel events fs path perf_hooks process
    punycode querystring readline sea sqlite stream string_decoder sys test timers tty url util v8 zlib
""".split()
NODE_MEMBERS = {
    "process": (r"binding|_linkedBinding|getBuiltinModule|dlopen|mainModule|execve|report|_\w+",
                "loads by a name, starts a program or reads what the machine is"),
    "crypto": (r"setEngine", "loads a library"), "test": (r"run", "starts programs"),
    "v8": (r"setFlagsFromString", "changes what the engine allows"),
}
# Behind these a value is given to something.
GIVES = ("=", "(", ",", ":", "[", "?", "|", "&", "=>", "...", "return", "yield", "default")
# What an object has, whichever it is, known by its name alone.
NODE_METHODS = {
    "loadExtension": "loads a library", "enableLoadExtension": "loads a library", "sendBeacon": "connects",
}
# What stands before the name of a member of a class.
MODIFIERS = ("async", "static", "public", "private", "protected", "override", "get", "set", "abstract", "declare",
             "readonly", "accessor")
# What a promise has that hands on what it gives.
PROMISED = ("then", "catch", "finally")
# What the module of a file has that loads nothing.
NODE_OWN = ("exports", "filename", "id", "isPreloading", "loaded", "path", "paths")
# What Node.js gives each file in CommonJS as an argument, which a `var` at its top goes on with.
WRAPPED = ("exports", "module", "require")
EVERYTHING = ("globalThis", "global", "window", "self")
# What is harmless of a module that is not: plain values, functions that only read
# what they are given, and types, which are nothing as a program runs.
NODE_SAFE = {name: set(text.split()) for name, text in {
    "net": """BlockList SocketAddress isIP isIPv4 isIPv6 AddressInfo ListenOptions NetConnectOpts OnReadOpts
        ServerOpts SocketConnectOpts SocketConstructorOpts TcpNetConnectOpts TcpSocketConnectOpts""",
    "http": """METHODS STATUS_CODES maxHeaderSize setMaxIdleHTTPParsers validateHeaderName validateHeaderValue
        AgentOptions ClientRequestArgs IncomingHttpHeaders IncomingMessage InformationEvent OutgoingHttpHeader
        OutgoingHttpHeaders OutgoingMessage RequestListener RequestOptions ServerOptions ServerResponse""",
    "https": "AgentOptions RequestOptions ServerOptions",
    "http2": """constants getDefaultSettings getPackedSettings getUnpackedSettings sensitiveHeaders
        ClientHttp2Session ClientHttp2Stream ClientSessionOptions ClientSessionRequestOptions Http2SecureServer
        Http2Server Http2ServerRequest Http2ServerResponse Http2Session Http2Stream IncomingHttpHeaders
        IncomingHttpStatusHeader OutgoingHttpHeaders SecureClientSessionOptions SecureServerOptions
        ServerHttp2Session ServerHttp2Stream ServerOptions ServerStreamResponseOptions Settings""",
    "tls": """CLIENT_RENEG_LIMIT CLIENT_RENEG_WINDOW DEFAULT_CIPHERS DEFAULT_ECDH_CURVE DEFAULT_MAX_VERSION
        DEFAULT_MIN_VERSION checkServerIdentity createSecureContext getCACertificates getCiphers rootCertificates
        Certificate CipherNameAndProtocol CommonConnectionOptions ConnectionOptions DetailedPeerCertificate
        EphemeralKeyInfo KeyObject PeerCertificate PxfObject SecureContext SecureContextOptions SecureVersion
        TLSSocketOptions TlsOptions""",
    "dns": """ADDRCONFIG ALL V4MAPPED AnyRecord CaaRecord LookupAddress LookupAllOptions LookupOneOptions
        LookupOptions MxRecord NaptrRecord RecordWithTtl ResolveOptions ResolverOptions ResolveWithTtlOptions
        SoaRecord SrvRecord TlsaRecord""",
    "os": "EOL constants",
}.items()}
# What every program has without loading it.
GLOBALS = {
    "fetch": "connects", "WebSocket": "connects", "WebSocketStream": "connects", "EventSource": "connects",
    "XMLHttpRequest": "connects", "WebTransport": "connects", "RTCPeerConnection": "connects",
    "Deno": "connects and starts programs", "Bun": "connects and starts programs", "importScripts": "loads a file", "Worker": "starts a file that is not read here",
    "SharedWorker": "starts a file that is not read here", "eval": "runs a text", "Function": "runs a text",
}
SOURCES = {".py": "python", ".js": "node", ".mjs": "node", ".cjs": "node", ".jsx": "node", ".ts": "node",
           ".mts": "node", ".cts": "node", ".tsx": "node", ".pyw": "python"}
# The programs in the first line of a script that has no such ending.
PROGRAMS = re.compile(rb"#!.*?\b(?:(python|pypy)|node|nodejs|deno|bun|tsx|ts-node)[\d.]*(?:\s|$)")
# What npm runs where a package is installed.
AT_INSTALL = ("preinstall", "install", "postinstall", "prepare")
UNREAD = "is a file that is not read here"
HANDED = "is handed on as a value"
TESTS = re.compile(r"(tests?|__tests__|examples?|bench(es|marks)?)/")
MANIFESTS = ("package.json", "pyproject.toml", "setup.py", "setup.cfg")
UNWRITTEN = "a name that is not written out"


class Unread(Exception):
    def __init__(self, line, why):
        super().__init__(why)
        self.line = line


def known(name, names, joined):
    """Returns the longest part of `name` that is in `names`, or None."""
    parts = name.split(joined)
    return next((one for end in range(len(parts), 0, -1) if (one := joined.join(parts[:end])) in names), None)


# --- Python ---

def of_python(name, packages):
    """Returns why the module or member `name` is reported, or None."""
    bad, good = known(name, PYTHON, "."), known(name, PYTHON_HARMLESS, ".")
    if bad and len(bad) >= len(good or ""):
        member = name[len(bad) + 1:].split(".")[0]
        return None if member in PYTHON_SAFE.get(bad, ()) else PYTHON[bad]
    if good:
        pattern, why = PYTHON_MEMBERS.get(good, ("(?!)", None))
        return why if re.fullmatch(pattern, name[len(good) + 1:].split(".")[0]) else None
    if known(name, packages, "."):
        return None
    top = name.split(".")[0]
    own = getattr(sys, "stdlib_module_names", ())
    return "is not known to be harmless" if top in own else "is a package that `packages` does not list"


def nothing(_level, _module, _name):
    """Stands for a project whose other files hand nothing on."""
    return {}


def python(text, packages, handed=nothing):
    """Returns the line, the name and the reason of each use that is reported, and the
    line and the name of each module that a call loads. `handed` gives what a file of
    the project has imported itself and so hands on: each name with its module."""
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError) as error:
        raise Unread(getattr(error, "lineno", None) or 1, getattr(error, "msg", None) or str(error)) from error
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    found, bound, loaded, called = [], {name: [name] for name in LOADERS[:1]}, {}, []
    # What takes the name of a member as a text, by what it is called here.
    takers = {name: name for name in PYTHON_TAKERS}
    # The modules that are followed only for what they have within.
    lent = set()
    # Where an import gives each name, and the place in the project of those of its files.
    imported, places = {}, {}

    def bind(here, name):
        """Notes what a name stands for: each thing, since functions have their own."""
        imported.setdefault(here, set()).add(next(around(node)))
        if name not in bound.setdefault(here, []):
            bound[here].append(name)

    def around(node):
        """Yields what has names of its own around `node`, from the inside out."""
        while node := parents.get(node):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef, ast.Module)):
                yield node

    def is_given(node):
        """Returns whether an import gives the name of `node` where it is. Those of a
        class are not known in its functions."""
        has = imported.get(node.id, ())
        return any(one in has and not (at and isinstance(one, ast.ClassDef)) for at, one in enumerate(around(node)))

    def judge(line, name):
        why = of_python(name, packages)
        if why:
            found.append((line, name, why))

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for one in node.names:
                first = one.name if one.asname else one.name.split(".")[0]
                bind(one.asname or first, first)
                loaded.setdefault(one.name, node.lineno)
        elif isinstance(node, ast.ImportFrom):
            for one in node.names:
                name = f"{'.' * node.level}{node.module or ''}.{one.name}"
                if given := handed(node.level, node.module or "", one.name):
                    # Another file has imported it, and it is what it is there.
                    for here, module in given.items():
                        bind(one.asname or here, module)
                    if one.name != "*":
                        continue
                places[name] = (node.level, ".".join(filter(None, (node.module, one.name))))
                if one.name in PYTHON_TAKERS:
                    takers[one.asname or one.name] = one.name
                if node.level:
                    # A file of the project may have imported it, and is read itself.
                    lent.add(name)
                    bind(one.asname or one.name, name)
                    continue
                if PYTHON_WITHIN.fullmatch(one.name):
                    found.append((node.lineno, name, "gives what is not named here"))
                elif name not in LOADERS:
                    judge(node.lineno, name)
                if name in PYTHON_MEMBERS or name in PYTHON or name in LOADERS or name == "importlib":
                    bind(one.asname or one.name, name)
                elif one.name != "*":
                    lent.add(name)
                    bind(one.asname or one.name, name)
                if one.name == "*" and (node.module in PYTHON_MEMBERS or node.module == "importlib"):
                    found.append((node.lineno, name, "gives what is not named here"))
    used = set()

    def loads(loader, call):
        """Returns the module that a call loads and the one that it gives, or None
        where that can't be read."""
        words = {one.arg: one.value for one in call.keywords}
        order = ("name", "package") if loader.endswith("import_module") else (
            "name", "globals", "locals", "fromlist", "level")
        if any(isinstance(one, ast.Starred) for one in call.args) or set(words) - set(order):
            return None, None
        words.update(zip(order, call.args))
        given, package = getattr(words.get("name"), "value", None), words.get("package")
        if not isinstance(given, str) or not given or "level" in words:
            return None, None
        if loader.endswith("import_module"):
            if given.startswith(".") and isinstance(getattr(package, "value", None), str):
                up = len(given) - len(given.lstrip("."))
                above = package.value.split(".")
                given = ".".join([*above[:len(above) - up + 1], given.lstrip(".")])
            elif given.startswith(".") and getattr(package, "id", None) != "__package__":
                return None, None
            return given, given
        # Without a list of names it gives the first of `a.b`.
        names = words.get("fromlist")
        empty = names is None or not (getattr(names, "elts", None) or getattr(names, "value", True))
        return given, given.split(".")[0] if empty else given

    def follow(node, first):
        """Judges what is used of `first`, which the name of `node` stands for."""
        name, top = first, node
        while isinstance(parents.get(top), ast.Attribute):
            top = parents[top]
            name += "." + top.attr
        loader = next((one for one in LOADERS if name == one or name.startswith(one + ".")), None)
        if loader:
            used.add("importlib")
            call = parents.get(top)
            if not isinstance(call, ast.Call) or call.func is not top:
                call = None
            given, returned = loads(loader, call) if call else (None, None)
            if given is None:
                found.append((node.lineno, UNWRITTEN, "nobody can read it here"))
                return
            called.append((node.lineno, given))
            if not given.startswith("."):
                judge(node.lineno, given)
            top, members = call, []
            while isinstance(parents.get(top), ast.Attribute):
                top = parents[top]
                members.append(top.attr)
            whole = ".".join([returned, *members])
            module = known(whole, (given, returned), ".")
            if given.startswith("."):
                lent.add(module)
            if members or not isinstance(parents.get(top), ast.Expr):
                taken(node, module, whole[len(module) + 1:].split("."), module)
            return
        module = known(name, loaded, ".") or first
        used.add(module)
        # What a file of the project hands on, taken of that file.
        level, path = places.get(first, (0, first))
        members = name[len(first) + 1:].split(".")
        for at, member in enumerate(members if first not in PYTHON_MEMBERS else ()):
            if given := handed(level, ".".join([path, *members[:at]]), member):
                real, rest = given[member], members[at + 1:]
                if real in LOADERS or not rest:
                    found.append((node.lineno, real, HANDED))
                else:
                    taken(node, real, rest, real)
                return
        taken(node, module, name[len(module) + 1:].split("."), first)

    def taken(node, module, members, first):
        """Judges the members that are taken of a module, one of the other."""
        within = next((one for one in members if PYTHON_WITHIN.fullmatch(one)), None)
        if within:
            found.append((node.lineno, f"{module}.{within}", "gives what is not named here"))
        elif first in lent:
            return
        elif members[0]:
            judge(node.lineno, f"{module}.{members[0]}")
        elif module in PYTHON_MEMBERS or of_python(module, packages) or module == "importlib":
            # Handed on, it can be used by whoever has it.
            found.append((node.lineno, module, HANDED))

    # What an import within a class gives is a member of it, and of what it makes.
    of_class = {name for name, scopes in imported.items() if any(isinstance(one, ast.ClassDef) for one in scopes)}

    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and node.attr in of_class and isinstance(node.ctx, ast.Load) \
                and getattr(node.value, "id", None) not in imported:
            for first in bound[node.attr]:
                follow(node, first)
        if isinstance(node, ast.keyword) and node.arg == "eval_str" and getattr(node.value, "value", None) is not False:
            found.append((node.value.lineno, "eval_str", "runs a text"))
        if isinstance(node, ast.Attribute) and node.attr in PYTHON_METHODS:
            found.append((node.lineno, f".{node.attr}", "connects, listens, resolves a name or starts a program"))
        if isinstance(node, ast.Attribute) and node.attr in PYTHON_ATTRIBUTES:
            found.append((node.lineno, f".{node.attr}", "gives what is not named here"))
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            # A name may be taken by its text, whatever takes it.
            named = [one for one in node.value.split(".") if one in PYTHON_METHODS or one in PYTHON_ATTRIBUTES]
            found += [(node.lineno, f".{one}", "is a name that gives what goes around the library") for one in named]
        taker = node.attr if isinstance(node, ast.Attribute) else takers.get(getattr(node, "id", None))
        if taker in PYTHON_TAKERS and isinstance(getattr(node, "ctx", None), ast.Load):
            call = parents.get(node)
            given = call.args if isinstance(call, ast.Call) and call.func is node else [None]
            given = given[1:2] if taker == "getattr" else given[:1] if taker == "methodcaller" else given
            texts = [getattr(one, "value", None) for one in given]
            if not texts or not all(isinstance(one, str) for one in texts):
                found.append((node.lineno, UNWRITTEN, "nobody can read it here"))
            for one in ".".join(one for one in texts if isinstance(one, str)).split("."):
                if PYTHON_WITHIN.fullmatch(one):
                    found.append((node.lineno, one, "gives what is not named here"))
        if not isinstance(node, ast.Name) or not isinstance(node.ctx, ast.Load):
            continue
        if node.id in PYTHON_WORDS and not is_given(node):
            found.append((node.lineno, node.id, PYTHON_WORDS[node.id]))
        if node.id not in bound:
            continue
        before = len(found)
        for first in bound[node.id]:
            follow(node, first)
        found[before:] = dict.fromkeys(found[before:])
    for name, line in loaded.items():
        # A module that is named nowhere else is loaded all the same.
        if name not in used and name != "importlib":
            judge(line, name)
    return found, called


# --- JavaScript and TypeScript ---

# Two further signs end a line, and one without a width is a space.
SPACE = re.compile(r"(?:[\s\ufeff]|//[^\n\r\u2028\u2029]*|/\*.*?\*/)+", re.S)
LINE = re.compile(r"[\n\u2028\u2029]")
WORD = re.compile(r"(?:[A-Za-z_$#@]|[^\x00-\x7f\s\ufeff])(?:[A-Za-z0-9_$]|[^\x00-\x7f\s\ufeff])*")
NUMBER = re.compile(r"\.?\d(?:[eE][+-]|[\w.])*")
STRING = re.compile(r"'((?:\\.|[^'\\\n])*)'|\"((?:\\.|[^\"\\\n])*)\"", re.S)
REGEX = re.compile(r"/(?:\\[^{0}]|\[(?:\\[^{0}]|[^\]\\{0}])*\]|[^/\\\[{0}])+/[a-z]*".format(r"\n\u2028\u2029"))
PIECE = re.compile(r"(?:\\.|\$(?!\{)|[^`\\$])*", re.S)
# After these a slash begins a regular expression, and after another word it divides.
BEFORE = set("return typeof instanceof in of new delete void throw case do else await yield default extends".split())
ESCAPE = re.compile(r"\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r\n|.))", re.S)


def unescaped(text):
    def one(match):
        code = match[1] or match[2] or match[3]
        return chr(int(code, 16)) if code else {"n": "\n", "t": "\t", "\n": "", "\r\n": "", "\u2028": "", "\u2029": ""}.get(match[4], match[4])
    return ESCAPE.sub(one, text)


def lines(text):
    return len(LINE.findall(text))


# What JSX begins with, unless it is the parameter of a function: `<T,>(a) => …`.
TAG = re.compile(r"<(?!\s*\w+\s*(?:,|extends\b))\s*(?:([A-Za-z_$][\w$]*)[\w$.:-]*|(?=>))")
# What is in a tag beside code: the names of its properties and their texts.
PROPERTY = re.compile(r"[\w$.:=-]+|\"[^\"]*\"|'[^']*'")
TAG_ENDS = re.compile(r"</[\s\w$.:-]*>")


def tokens(text, markup=False):
    """Returns each token: its kind, its value and its line. What a template puts in
    is code, and stands after it in brackets, and so is what JSX does, which a file has
    where `markup` says so."""
    found, open_, at, line = [], [], 0, 1
    # Where each token begins, by which two signs are told from one of two.
    begins = []

    def divides(last=-1):
        """Returns whether a slash here divides, or None where that can't be told."""
        if len(found) < -last:
            return False
        kind, value, on = found[last]
        if kind == "word":
            return value not in BEFORE or (len(found) > -last and found[last - 1][1] in (".", "?."))
        if kind != "sign":
            return True
        if value == ")":
            return not closed[0]
        if value in ("+", "-"):
            # Behind `++` nothing but a division can stand.
            run = 1
            while run < len(begins) and found[-run - 1][1] == value and begins[-run - 1] == begins[-run] - 1:
                run += 1
            return run % 2 == 0
        if value == "!":
            # TypeScript has it behind a value too, on the same line.
            behind = divides(last - 1)
            return behind if not behind or found[last - 1][2] == on else None
        return {"]": True, "}": None}.get(value, False)

    closed = [False]
    while at < len(text):
        begins += [at] * (len(found) - len(begins))
        within = open_[-1] if open_ else None
        if within == "<>" and text[at] not in "{<":
            # The text between two tags runs to the next one, or to code.
            stop = re.compile(r"[{<]|$(?!\n)").search(text, at).start()
            line, at = line + lines(text[at:stop]), stop
            continue
        if within in ("<", "<>") and text[at] == "{":
            open_.append("{}")
            found.append(("sign", "(", line))
            at += 1
            continue
        if within == "<>" and (match := TAG_ENDS.match(text, at)) or within == "<" and (match := re.compile("/>").match(text, at)):
            open_.pop()
            found.append(("markup", None, line))
            line, at = line + lines(match[0]), match.end()
            continue
        if within == "<" and text[at] == ">":
            open_[-1], at = "<>", at + 1
            continue
        if within in ("<", "<>") or markup and text[at] == "<" and text[at - 1:at] != "<" and divides() is not True:
            match = TAG.match(text, at)
            if match:
                open_.append("<")
                if match[1] and match[1][0].isupper():
                    found.append(("word", match[1], line))
            else:
                match = PROPERTY.match(text, at) if within == "<" else None
            if match:
                line, at = line + lines(match[0]), match.end()
                continue
            if within and not SPACE.match(text, at):
                raise Unread(line, "a tag of JSX in a form that is not read here")
        space = SPACE.match(text, at)
        if space:
            line += lines(space[0])
            at = space.end()
            continue
        c = text[at]
        if c in "'\"":
            match = STRING.match(text, at)
            if not match:
                raise Unread(line, "a string that does not end")
            found.append(("string", unescaped(match[1] if match[1] is not None else match[2]), line))
        elif c == "}" and within == "{}":
            open_.pop()
            found.append(("sign", ")", line))
            closed[0], at = False, at + 1
            continue
        elif c == "`" or (c == "}" and open_ and open_[-1] == "${"):
            if c == "}":
                open_.pop()
                found.append(("sign", ")", line))
                closed[0] = False
            match = PIECE.match(text, at + 1)
            if text.startswith("${", match.end()):
                # Only the start of a template is a token, whose text is not known.
                if c == "`":
                    found.append(("string", None, line))
                line += lines(text[at:match.end()])
                open_.append("${")
                found.append(("sign", "(", line))
                at = match.end() + 2
                continue
            if not text.startswith("`", match.end()):
                raise Unread(line, "a template that does not end")
            if c == "`":
                found.append(("string", unescaped(match[0]), line))
            line += lines(text[at:match.end()])
            at = match.end() + 1
            continue
        elif WORD.match(text, at):
            match = WORD.match(text, at)
            found.append(("word", match[0], line))
        elif NUMBER.match(text, at):
            match = NUMBER.match(text, at)
            found.append(("number", match[0], line))
        elif c == "\\":
            raise Unread(line, "a name that is written in numbers")
        elif c == "/" and divides() is not True:
            match = REGEX.match(text, at)
            if not match and divides() is False:
                raise Unread(line, "a regular expression that does not end")
            if divides() is None:
                # Behind a block it is one, and behind an object it divides, which would
                # be code that nobody has read.
                if match:
                    raise Unread(line, "a slash that divides or begins a regular expression")
                match = re.compile("/").match(text, at)
            found.append(("regex", match[0], line))
        else:
            sign = next((s for s in ("...", "=>", "?.") if text.startswith(s, at)), c)
            if sign == "?." and text[at + 2:at + 3].isdigit():
                sign = "?"
            if sign in "([{":
                before = found[-1][1] if found and found[-1][0] == "word" else None
                if found[-2:-1] and found[-2][1] in (".", "?."):
                    before = None
                open_.append((sign, before in ("if", "while", "for", "with")))
            elif sign in (")", "]", "}"):
                if not open_ or open_[-1] in ("${", "{}") or "([{".index(open_[-1][0]) != ")]}".index(sign):
                    raise Unread(line, f"a `{sign}` that closes nothing")
                closed[0] = open_.pop()[1]
            found.append(("sign", sign, line))
            at += len(sign)
            continue
        line += lines(match[0])
        at = match.end()
    if open_:
        raise Unread(line, "a bracket that does not close")
    return found


def of_node(name, packages):
    """Returns the module or member as it is reported and why, or None."""
    module, _, member = name.partition("\0")
    plain = module.removeprefix("node:")
    if module.startswith(("./", "../")) or module in (".", ".."):
        return None
    shown = f"{plain}.{member}" if member else plain
    bad = known(plain, NODE, "/")
    if bad:
        return None if member in NODE_SAFE.get(plain, ()) else (shown, NODE[bad])
    if known(plain, NODE_HARMLESS, "/"):
        pattern, why = NODE_MEMBERS.get(plain, ("(?!)", None))
        return (shown, why) if re.fullmatch(pattern, member) else None
    if module.startswith("node:") or module.startswith("_"):
        return shown, "is not known to be harmless"
    return None if known(module, packages, "/") else (plain, "is a package that `packages` does not list")


class Script:
    """Reads the tokens of one file."""

    def __init__(self, text, packages, markup):
        self.all, self.packages, self.found = tokens(text, markup), packages, []
        # What a name of the file stands for: each module as a whole, or None for one
        # that is harmless, with the block that has it and the place. "" is everywhere.
        self.bound = {"process": [("", "process", None)]}
        # The names that the file gives itself, each with the blocks that have it.
        self.own, self.skip = {}, set()
        # Those of them that are types alone, and where `self` and `module` are given.
        self.types, self.scopes = set(), {}
        # The files of the project that it loads, each with its line.
        self.files = []
        # The bracket that each one that closes belongs to.
        self.opened = {}
        self.around = self.brackets()

    def brackets(self):
        """Returns the bracket that each token is directly in, or None."""
        found, open_ = [], []
        for at in range(len(self.all)):
            value = self.value(at)
            if value in (")", "]", "}") and open_:
                self.opened[at] = open_.pop()
            found.append(open_[-1] if open_ else None)
            if value in ("(", "[", "{"):
                open_.append(at)
        return found

    def has_members(self, at):
        """Returns whether the brace at `at` opens a class, an object or a type, whose
        parts have names, and not a block."""
        return self.opens(at) is not None

    def opens(self, at):
        """Returns what the brace at `at` opens: a `class`, an `interface`, a `type`, a
        `value`, which may be a type too, or None for a block."""
        if at is None or self.value(at) != "{":
            return None
        before = self.value(at - 1)
        if before == ":":
            # Behind the name of a member or an argument, and not behind a label.
            return "value" if self.value(self.around[at] or 0) == "(" or self.has_members(self.around[at]) else None
        if before == "=" and self.value(at - 3) == "type" and self.value(at - 4) not in (".", "?."):
            return "type"
        if before in ("=", "(", ",", "[", "?", "|", "&", "<", "...", "return", "default", "yield", "await", "of", "in"):
            return "value"
        if before in ("try", "else", "do", "finally", "catch", "static"):
            return None
        place = at - 1
        while place >= 0 and self.around[place] == self.around[at] and self.value(place) not in (";", "}"):
            if self.value(place) in ("class", "interface", "type") and self.value(place - 1) != ".":
                return self.value(place)
            if self.value(place) == "=>" and self.value(place + 1) == "{":
                return None
            if self.value(place) == ")":
                return "class" if self.extends(place) else None
            place -= 1
        return None

    def extends(self, at):
        """Returns whether the bracket that closes at `at` is of what a class extends:
        `class A extends mixin(B)`."""
        place = self.opened.get(at, 0) - 1
        while place > 0 and self.value(place) != "extends":
            # Back over `a.b<C>(d)`.
            if self.value(place) in (")", "]"):
                place = self.opened[place] - 1
            elif self.value(place) == ">":
                place = self.before_types(place)
            elif self.is_word(place) and self.value(place - 1) in (".", "?."):
                place -= 2
            elif self.is_word(place) and self.value(place - 1) == "extends":
                place -= 1
            else:
                return False
        place -= 1
        if self.value(place) == ">":
            place = self.before_types(place)
        return self.value(place) == "class" or self.is_word(place) and self.value(place - 1) == "class"

    def before_types(self, at):
        """Returns the place before the `<` that the `>` at `at` belongs to."""
        deep = 0
        while at >= 0:
            deep += {">": 1, "<": -1}.get(self.value(at), 0)
            at = self.opened.get(at, at) - 1
            if not deep:
                break
        return at

    def behind_types(self, at):
        """Returns the place behind `<A, B>` where that begins at `at`, or else `at`."""
        deep, place = 0, at
        while self.value(at) == "<" and place < len(self.all):
            deep += {"<": 1, ">": -1}.get(self.value(place), 0)
            place = self.closing(place) + 1
            if not deep:
                return place
        return at

    def value(self, at):
        return self.all[at][1] if 0 <= at < len(self.all) and self.all[at][0] in ("word", "sign") else None

    def is_word(self, at):
        return 0 <= at < len(self.all) and self.all[at][0] == "word"

    def text(self, at):
        """Returns the string at `at`, or False where there is none."""
        return self.all[at][1] if 0 <= at < len(self.all) and self.all[at][0] == "string" else False

    def say(self, at, name, why):
        self.found.append((self.all[at][2], name, why))

    def judge(self, at, module, member=""):
        if module.startswith("."):
            self.files.append((self.all[at][2], module))
        said = of_node(f"{module}\0{member}", self.packages)
        if said:
            self.say(at, *said)

    def closing(self, at):
        """Returns where the bracket at `at` closes."""
        deep = 0
        for place in range(at, len(self.all)):
            deep += {"(": 1, "[": 1, "{": 1, ")": -1, "]": -1, "}": -1}.get(self.value(place), 0)
            if not deep:
                return place
        return len(self.all)

    def names(self, at):
        """Reads `{ a, b as c, type D }` or `{ a, b: c }` from `at`: each name, what it
        is called here, and whether it is a type alone. The name is `...` for all the
        rest, and None where it can't be read."""
        end, place, found = self.closing(at), at + 1, []
        while place < end:
            stop = place
            while stop < end and self.value(stop) != ",":
                stop = self.closing(stop) + 1 if self.value(stop) in ("(", "[", "{") else stop + 1
            part = [self.all[one][1] for one in range(place, stop)]
            only = len(part) > 1 and part[0] == "type" and part[1] != "as"
            part = part[1:] if only else part
            if part[:1] == ["..."]:
                found.append(("...", part[1] if len(part) > 1 else None, False))
            elif part[:1] == ["["]:
                close = self.closing(place)
                name = self.text(place + 1) or None if close == place + 2 else None
                found.append((name, self.value(close + 2), False))
            elif part:
                here = part[2] if len(part) > 2 and part[1] in ("as", ":") else part[0]
                found.append((part[0], here, only))
            place = stop + 1
        return found, end

    def whole(self, at, module, here, everywhere=False):
        """Notes that `here` stands for all of a module, whose uses are judged."""
        self.give(here, self.around[at])
        if module.startswith("."):
            self.files.append((self.all[at][2], module))
        judged = of_node(f"{module}\0", self.packages) or module.removeprefix("node:") in NODE_MEMBERS
        block = self.around[at]
        # A `var` is known in all of its function, and an argument in the block behind.
        block = "" if everywhere or self.value(block or 0) == "(" else block
        self.bound.setdefault(here, []).append((block, module if judged else None, at))
        if judged:
            self.unused[here, module] = at

    def is_within(self, at, block):
        """Returns whether the token at `at`, or None, is in the bracket `block`."""
        while at is not None and at != block:
            at = self.around[at]
        return at is not None

    def give(self, here, block):
        """Notes that the file gives the name `here` itself in `block`, or at its top."""
        self.own.setdefault(here, set()).add(block)

    def typed(self, here, block):
        """Notes that the file gives the name `here` to a type alone."""
        self.types.add(here)
        self.give(here, block)

    def is_own(self, at):
        """Returns whether the name at `at` is one that a block around it gives. What
        makes or calls one that is a type alone has the global of that name."""
        if self.is_argument(at):
            return True
        if self.value(at) in self.types and (self.value(at - 1) == "new" or self.value(at + 1) == "("):
            return False
        blocks, block = self.own.get(self.value(at), ()), at
        while blocks and block is not None:
            block = self.around[block]
            if block in blocks:
                return True
        return False

    def meant(self, at):
        """Returns the modules that the name at `at` may stand for: those of the
        innermost block around it that gives it one, with what an argument or a `var`
        may give it within that block, or else all."""
        given = self.bound.get(self.value(at), [])
        ranges = self.known(at) if self.value(at) == "process" else ()
        if ranges:
            # It is what the innermost of them gives, and what is given to it there.
            start, end = min(ranges, key=lambda one: one[1] - one[0])
            return dict.fromkeys(module for _, module, where in given if module and where is not None and start <= where <= end)
        wide, block = [(module, where) for block, module, where in given if block == ""], at
        while block is not None:
            block = self.around[block]
            own = [module for one, module, _ in given if one == block]
            if own:
                inner = [module for module, where in wide if block is None or self.is_within(where, block)]
                return dict.fromkeys(filter(None, own + inner))
        return dict.fromkeys(module for _, module, _ in given if module)

    def asked(self, at):
        """Returns whether only the type of the name at `at`, or of a member of it, is
        asked by `typeof`. What is called there runs."""
        if self.value(at - 1) != "typeof":
            return False
        end = at
        while self.member(end):
            end += 2 if self.is_word(end + 2) else 3 + (self.value(end + 1) == "?.")
        behind = end + 1 + (self.value(end + 1) == "?.")
        return self.value(behind) != "(" and self.text(end + 1) is False

    @staticmethod
    def leads(module):
        """Returns whether a harmless module has members that are not."""
        return module.removeprefix("node:") in NODE_MEMBERS

    def taken(self, at, module, names):
        for name, here, only in names:
            if only:
                continue
            if name == "default":
                self.whole(at, module, here)
                continue
            self.give(here, self.around[at])
            if name in ("...", None):
                if of_node(f"{module}\0", self.packages) or self.leads(module):
                    self.say(at, *((module.removeprefix("node:"), HANDED) if name else (UNWRITTEN, "nobody can read it here")))
            else:
                # What a call gives is read again as a name of its own.
                if name != "getBuiltinModule" or at in self.skip:
                    self.judge(at, module, str(name))
        if not names:
            self.judge(at, module)

    def imported(self, at):
        """Reads the `import` at `at`."""
        after = at + 1
        if self.value(after) == "(":
            return self.called(at, after)
        if self.value(after) in (".", ":", "?") or self.defines(at):
            return None
        if self.text(after) is not False:
            return self.judge(at, self.text(after))
        types = self.value(after) == "type" and (
            self.value(after + 1) in ("{", "*") or (self.is_word(after + 1) and (
                self.value(after + 1) != "from" or self.value(after + 2) == "from")))
        after += types
        wholes, names = [], None
        while after < len(self.all):
            if self.value(after) == "{":
                names, after = self.names(after)
            elif self.value(after) == "*":
                wholes.append(self.value(after + 2))
                after += 2
            elif self.value(after) == "=":
                # TypeScript's `import a = require("…")` is read there.
                self.skip.update(range(at + 1, after))
                return None
            elif self.value(after) == "from" and self.text(after + 1) is not False:
                break
            elif self.is_word(after):
                wholes.append(self.value(after))
            after += 1
        else:
            raise Unread(self.all[at][2], "an import that names no module")
        self.skip.update(range(at, after + 2))
        module = self.text(after + 1)
        if types:
            for here in [*wholes, *(here for _, here, _ in names or ())]:
                self.typed(here, self.around[at])
            return None
        for here in wholes:
            self.whole(at, module, here)
        if names is not None:
            self.taken(at, module, names)
            for here in (here for _, here, only in names if only):
                self.typed(here, self.around[at])
        return None

    def exported(self, at):
        """Reads what an `export` at `at` passes on of a module."""
        after, names = at + 1, None
        types = self.value(after) == "type" and self.value(after + 1) in ("{", "*")
        after += types
        if self.value(after) == "{":
            names, after = self.names(after)
        elif self.value(after) == "*":
            after += 2 if self.value(after + 1) == "as" else 0
        else:
            return
        if self.value(after + 1) == "from" and self.text(after + 2) is not False:
            self.skip.update(range(at, after + 3))
            if types:
                return
            module = self.text(after + 2)
            if names is None or any(name == "default" and not only for name, _, only in names):
                # Another file has all of it then.
                self.say(at, module.removeprefix("node:"), HANDED) if self.leads(module) else self.judge(at, module)
                names = [one for one in names or () if one[0] != "default"]
                if not names:
                    return
            self.taken(at, module, names)

    def called(self, at, bracket):
        """Reads a call that loads the module in the brackets."""
        name = self.text(bracket + 1)
        if not name or self.value(bracket + 2) not in (")", ","):
            return self.say(at, UNWRITTEN, "nobody can read it here")
        start, end = at - 1, self.closing(bracket)
        while True:
            if self.value(start) == "await":
                start -= 1
            elif self.value(start) == "(" and self.value(end + 1) == ")" and (
                    not self.is_word(start - 1) or self.value(start - 1) in BEFORE):
                start, end = start - 1, end + 1
            elif self.value(end + 1) in (".", "?.") and self.value(end + 2) == "default":
                # An import has all of a module by this name.
                end += 2
            elif self.value(end + 1) == "!" and self.value(end + 2) in (".", "[", "(", ")", ";", ","):
                # TypeScript has it behind a value.
                end += 1
            elif self.value(at) == "import" and self.member(end) in PROMISED[1:] and self.passed(end):
                # What follows has the module all the same.
                end = self.passed(end)
            else:
                break
        member, plain = self.member(end), name.removeprefix("node:")
        if member == "getBuiltinModule":
            return None
        if member in PROMISED and self.leads(name):
            return self.awaited(at, name, end + 3) if member == "then" else self.say(at, plain, HANDED)
        if member:
            return self.judge(at, name, member)
        if member == "" and self.value(start) == "=" and (
                self.value(end + 1) in (None, ";", ",", "}", ")") or self.is_word(end + 1)):
            here, before = self.value(start - 1), self.value(start - 2)
            if here == "}":
                return self.taken(at, name, self.parted(start))
            if self.value(start - 3) == "export" and self.leads(name):
                return self.say(at, plain, HANDED)
            if self.is_word(start - 1) and before not in (".", "?.", ":"):
                return self.whole(at, name, here, before not in ("const", "let", "import"))
        if plain in NODE_MEMBERS and plain != "test" and (member is None or self.value(start) in GIVES):
            return self.say(at, plain, HANDED if member == "" else "gives what is not named here")
        return self.judge(at, name)

    def passed(self, at):
        """Returns where the call of the member that is taken of what is at `at` ends, or
        None where it is not called."""
        end = at + 2 if self.is_word(at + 2) else self.closing(at + 1 + (self.value(at + 1) == "?."))
        end += 1 + (self.value(end + 1) == "?.")
        return self.closing(end) if self.value(end) == "(" else None

    def awaited(self, at, module, bracket):
        """Reads `then(` behind an import: what its function calls the module, or the
        names that it takes of it."""
        place = bracket + 1 + (self.value(bracket + 1) == "(")
        shut = place + (place > bracket + 1)
        if self.value(bracket) == "(" and self.value(place) == "{" and self.value(self.closing(place) + 2) == "=>":
            return self.taken(place, module, self.names(place)[0])
        if self.value(bracket) == "(" and self.is_word(place) and self.value(shut + 1) == "=>":
            self.skip.add(place)
            return self.whole(place, module, self.value(place))
        return self.say(at, module.removeprefix("node:"), HANDED)

    def parted(self, equals):
        """Returns the names in the braces before the `=` at `equals`."""
        place = equals - 2
        while place >= 0 and (self.value(place) != "{" or self.around[place] != self.around[equals]):
            place -= 1
        return self.names(place)[0]

    def compared(self, start, end):
        """Returns whether what is from `start` to `end` is only compared."""
        behind = self.value(start - 1) == "=" and self.value(start - 2) in ("=", "!")
        return behind or (self.value(end + 1) in ("=", "!") and self.value(end + 2) == "=")

    def declared(self):
        """Notes the names that the file itself gives, each in its block. What is only
        declared, as TypeScript has it, is given nowhere."""
        for at in range(len(self.all)):
            value, before, block = self.value(at), self.value(at - 1), self.around[at]
            if value not in ("function", "class", "const", "let", "var") or before in (".", "?.", "declare", "abstract"):
                continue
            name = at + 1 + (self.value(at + 1) == "*")
            if value in ("function", "class") and self.is_part(at):
                # Its name is known within it alone.
                if self.is_word(name) and self.value(name) != "extends":
                    for one in self.parts(name, value):
                        self.give(self.value(name), one)
                continue
            if self.value(name) == "{" and value in ("const", "let", "var"):
                here = [one for _, one, _ in self.names(name)[0]]
            else:
                here = [self.value(name)] if self.is_word(name) and self.value(name) != "enum" else []
            if value == "var" and block is None:
                here = [one for one in here if not self.keeps(one, name)]
            # A `var` in a block belongs to the function around it.
            for one in here if block is None or value != "var" else ():
                self.give(one, block)
                if value in ("const", "let"):
                    # Nothing that a module gives, unless that is seen where it is read.
                    self.bound.setdefault(one, []).append((block, None, at))

    def keeps(self, name, at):
        """Returns whether a `var` at the top of the file, whose name or braces are at `at`,
        may leave `name` what it was: it has no value, or one that is made of that name."""
        if name in WRAPPED:
            # A function further down may run before the value is given.
            return True
        start = self.closing(at)
        end = self.ends(start + (start > at))
        equals = next((one for one in range(start + 1, end) if self.value(one) == "=" and self.around[one] == self.around[at]), None)
        return equals is None or any(
            self.value(one) == name and self.value(one - 1) not in (".", "?.") and not self.defines(one)
            for one in range(equals + 1, min(end + 1, len(self.all))))

    def is_part(self, at):
        """Returns whether the `function` or `class` at `at` is part of an expression."""
        start = at - 1 if self.value(at - 1) == "async" else at
        before = self.value(start - 1)
        if self.is_word(start - 1):
            return before in BEFORE and before not in ("default", "else", "do") and self.value(start - 2) not in (".", "?.")
        if before == ">" and self.all[start - 1][2] < self.all[start][2] and self.is_word(self.before_types(start - 1)):
            # A type ends the line before: `type A = B<C>`.
            return False
        return before is not None and before not in (";", "}", "{", ")", "]")

    def parts(self, name, kind):
        """Returns the brackets of the function or the class whose name is at `name`, in
        which that name is known: of its arguments and its body."""
        place, found = self.behind_types(name + 1), []
        if kind == "function" and self.value(place) == "(":
            found, place = [place], self.body(self.closing(place) + 1)
        while kind == "class" and place < len(self.all) and self.value(place) != ";" and self.opens(place) != "class":
            place = self.closing(place) + 1
        return found + [place] if self.value(place) == "{" else found

    def body(self, behind):
        """Returns where the body of a function begins, or its `=>` stands, past the type
        that it gives back. `behind` is the place behind its arguments."""
        while behind < len(self.all) and self.value(behind) not in ("=>", ";", ")", "]", "}") and not (
                self.value(behind) == "{" and self.value(behind - 1) not in (":", "|", "&")):
            behind = self.closing(behind) + 1
        return behind

    def begins(self, at, kind):
        """Returns whether a member begins with the name at `at`, in the braces of a `kind`:
        behind a sign that ends one, a word that belongs to it, or a value or a type that
        ends on the line before. Nothing else has a name right behind a value."""
        before, typed = self.value(at - 1), kind in ("interface", "type")
        if before in ("{", "}", ";", ",", *MODIFIERS):
            return True
        if at and self.all[at - 1][0] != "sign":
            return before not in BEFORE or self.value(at - 2) in (".", "?.") or before == "void" and typed
        # In an expression, `a > b()` compares, and there is none among types.
        return before in (")", "]") or before == ">" and typed

    def is_method(self, at):
        """Returns whether the name at `at` is that of a method or a field that a class, an
        object or a type gives there."""
        kind, before = self.opens(self.around[at]), self.value(at - 1)
        if not kind:
            return False
        many = before == "*" and self.value(at - 2) in ("{", "}", ";", ",", *MODIFIERS)
        starts = many or self.begins(at, kind)
        after = at + 1
        if kind == "class" and starts and not many and before != "," and (
                self.value(after) in (";", "}") or self.value(after) == "=" and self.value(after + 1) != "="):
            return True
        if self.value(after) == "?" and self.value(after + 1) in ("(", "<"):
            after += 1
        after = self.behind_types(after)
        if self.value(after) != "(" or not (starts or before in ("*", ">")):
            return False
        # In a block it is a call, with another block behind it.
        behind = self.value(self.closing(after) + 1)
        return behind == "{" or starts and (behind == ":" or behind == ";" and kind != "value")

    def defines(self, at):
        """Returns whether the name at `at` is given here, and not used."""
        before, after = self.value(at - 1), self.value(at + 1)
        if self.value(at - 2) in (".", "?.") and self.is_word(at - 1):
            # A member of that name, with the end of a line behind it.
            before = None
        if before in ("type", "interface") and self.all[at - 1][2] != self.all[at][2]:
            before = None
        if before in ("function", "class", "interface", "type", "enum") or self.asked(at) or (
                before in ("const", "let", "var") or after == ":" and before in ("{", ",", "(")):
            return True
        if after in ("?",) and self.value(at + 2) == ":" and before in ("{", ",", ";", "("):
            return True
        # A field of an interface or a class: no value stands right behind another word.
        kind = self.opens(self.around[at])
        if kind and self.begins(at, kind) and (after == ":" or after in ("?", "!") and self.value(at + 2) == ":"):
            return True
        return self.is_method(at)

    def read(self):
        self.unused = {}
        self.declared()
        if None in self.own.get("process", ()):
            self.bound["process"].pop(0)
        for at in range(len(self.all)):
            if at in self.skip or not self.is_word(at) or self.value(at - 1) in (".", "?."):
                continue
            if self.value(at) == "import":
                self.imported(at)
            elif self.value(at) == "export":
                self.exported(at)
            elif self.value(at) == "require" and self.value(at + 1) == "(" and not self.defines(at):
                self.called(at, at + 1)
        for at in range(len(self.all)):
            if at not in self.skip and self.is_word(at):
                self.word(at)
            elif self.value(at - 1) == "[" and self.value(at + 1) == "]" and self.text(at):
                # A member that is taken by its name as a text, unless it is a list.
                if self.is_word(at - 2) and self.value(at - 2) not in BEFORE or (
                        self.value(at - 2) in (")", "]", ".", "?.")):
                    self.taken_off(at, self.text(at), at + 1)
        for (_, module), at in self.unused.items():
            self.judge(at, module)
        return self.found

    def gives(self, at):
        """Returns whether `self` or `module` is a name of the file's own here: it is
        declared in a block around it, or is an argument of a function around it."""
        name = self.value(at)
        return self.defines(at) or name in ("self", "module") and self.is_argument(at)

    def is_argument(self, at):
        """Returns whether the name at `at`, one that every program has, is an argument
        of a function around it, or is given by a `for`, a `catch` or a declaration there."""
        name = self.value(at)
        return (name in GLOBALS or name in EVERYTHING or name == "module") and bool(self.known(at))

    def known(self, at):
        """Returns from where to where the name at `at` is known, for each argument or
        declaration of that name that `at` is within."""
        name = self.value(at)
        if name not in self.scopes:
            places = (place for place in range(len(self.all)) if self.value(place) == name)
            self.scopes[name] = [one for one in map(self.scope, places) if one]
        return [(start, end) for start, end in self.scopes[name] if start <= at <= end]

    def scope(self, place):
        """Returns from where to where the name that is given at `place` is known, or
        None where nothing gives it."""
        before, after = self.value(place - 1), self.value(place + 1)
        if before in (".", "?.") or after == ":" and self.value(self.around[place] or 0) == "{":
            return None
        if after == "=>":
            # What a function gives back stands there too.
            typed = before in ("|", "&", "is", "extends", "typeof") or before == ":" and self.value(place - 2) == ")"
            return None if typed else (place, self.ends(place + 2))
        # Out of `{ a: [module] }`, to what it is taken apart for.
        out = place
        while self.around[out] is not None and self.value(self.around[out]) in ("{", "[") and (
                self.value(out - 1) in ("{", "[", ",", ":", "...")):
            out = self.around[out]
            if self.value(out) == "[" and self.value(self.closing(out) + 1) == ":":
                # The name of a member that is put together: `{ [module]: a }`.
                return None
        open_, word = self.around[out], self.value(out - 1)
        if word in ("const", "let", "var") and self.value(out - 2) == "declare":
            return None
        if word in ("const", "let", "var") and (self.value(open_ or 0) != "("):
            while word == "var" and open_ is not None and not self.is_body(open_):
                open_ = self.around[open_]
            if open_ is None:
                return None if word == "var" and self.keeps(self.value(place), out) else (0, len(self.all))
            return open_, self.closing(open_)
        if open_ is None or self.value(open_) != "(":
            return None
        behind = self.closing(open_) + 1
        if word in ("const", "let", "var"):
            return open_, self.ends(behind)
        # A value that it has where none is given, or its type, is no name of its own.
        if word not in ("(", ",", "...", "public", "private", "protected", "override", "readonly") or after not in (
                ",", ")", "]", "}", "=", ":", "?") or not self.has_arguments(open_):
            return None
        behind = self.body(behind)
        return open_, self.ends(behind + (self.value(behind) == "=>"))

    def has_arguments(self, open_):
        """Returns whether the bracket at `open_` has the arguments that a function is
        given, and not those of a call."""
        behind, name = self.closing(open_) + 1, open_ - 1
        if self.value(behind) == "=>":
            return True
        if self.value(name) == ">":
            name = self.before_types(name)
        if self.value(behind) in ("{", ":"):
            if self.value(name) == "function" or self.value(name) == "*" and self.value(name - 1) == "function":
                return True
            if self.value(name) == "catch" and self.value(name - 1) not in (".", "?."):
                return True
            if self.is_word(name) and (self.value(name - 1) == "function" or self.is_method(name) or (
                    self.value(name - 1) == "*" and self.value(name - 2) == "function")):
                return True
        if self.value(behind) != ":" or self.value(self.body(behind)) != "=>":
            return False
        # `(a): b => c` is a function, unless it is within `d ? (a) : b => c`.
        place = open_ - 1
        while place >= 0 and self.around[place] == self.around[open_] and self.value(place) not in (";", ",", "?", "case"):
            place = self.opened.get(place, place) - 1
        return self.value(place) not in ("?", "case") or self.around[place] != self.around[open_]

    def is_body(self, at):
        """Returns whether the brace at `at` opens the body of a function."""
        if self.value(at - 1) == "=>":
            return True
        start = next((one for one in range(at - 1, -1, -1) if self.closing(one) == at - 1), 0) if self.value(at - 1) == ")" else 0
        return bool(start) and self.value(start - 1) not in ("if", "while", "for", "switch", "with", "catch")

    def ends(self, at):
        """Returns where the block or the expression that begins at `at` ends."""
        if self.value(at) == "{":
            return self.closing(at)
        while at < len(self.all) and self.value(at) not in (",", ";", ")", "]", "}"):
            at = self.closing(at) if self.value(at) in ("(", "[", "{") else at
            ended = self.all[at][0] != "sign" or self.value(at) in (")", "]", "}") if at < len(self.all) else True
            if ended and (self.is_word(at + 1) or self.value(at + 1) in ("{", "}")) and self.all[at + 1][2] != self.all[at][2]:
                return at
            at += 1
        return at

    def is_global(self, at):
        """Returns whether the `this` at `at` is that of a function which is called where
        it stands, and so everything that a program has."""
        block = self.around[at]
        if self.value(block or 0) != "{" or self.value(block - 1) != ")":
            return False
        start = next((one for one in range(block - 2, -1, -1) if self.value(one) == "(" and self.closing(one) == block - 1), 0)
        behind = self.closing(block) + 1
        behind += self.value(behind) == ")"
        return "function" in (self.value(start - 1), self.value(start - 2)) and self.value(behind) == "("

    def member(self, at):
        """Returns the name that is taken of what is at `at`, None where it can't be
        read, and "" where nothing is."""
        after = self.value(at + 1)
        if after in (".", "?.") and self.is_word(at + 2):
            return self.value(at + 2)
        if after == "[" or (after == "?." and self.value(at + 2) == "["):
            place = at + (2 if after == "[" else 3)
            return self.text(place) or None if self.value(place + 1) == "]" else None
        return ""

    def taken_off(self, at, name, end):
        """Judges a member that is known by its name, whatever it is of. Returns whether
        it is one. Its name ends at `end`."""
        after = end + 1 + (self.value(end + 1) == "?.")
        if name == "getBuiltinModule":
            if self.value(after) == "(":
                self.called(at, after)
            else:
                self.say(at, UNWRITTEN, "nobody can read it here")
        elif name == "require" and self.value(after) == "(" and self.value(at - 2) != "this":
            self.say(at, UNWRITTEN, "nobody can read it here")
        elif name == "constructor":
            # Of a function it makes one of a text, and of a module it loads.
            reads = self.value(end + 1) in (".", "?.") and self.value(end + 2) in ("name", "prototype")
            start = at
            while start > 1 and self.value(start - 1) in (".", "?."):
                start -= 2
            if not reads and not self.compared(start, end):
                self.say(at, name, "runs a text")
        elif name in NODE_METHODS:
            self.say(at, f".{name}", NODE_METHODS[name])
        else:
            return False
        return True

    def word(self, at):
        name, before = self.value(at), self.value(at - 1)
        dotted = before in (".", "?.")
        parted = before in ("{", ",") and self.value(at + 1) in (":", "}", ",", "=")
        if (dotted or parted) and (name != "require" or dotted) and self.taken_off(at, name, at):
            return None
        if dotted:
            return None
        if name == "this" and self.is_global(at):
            self.say(at, name, "gives what is not named here")
            return None
        if name == "module" and not self.is_own(at) and not self.gives(at):
            member = self.member(at)
            follows = (self.is_word(at + 1) or self.text(at + 1) is not False) and self.all[at + 1][2] == self.all[at][2]
            if member not in NODE_OWN and not self.asked(at) and not follows and not self.compared(at, at):
                self.say(at, name, "loads by a name")
            return None
        if name == "require" and self.value(at + 1) != "(" and not self.defines(at):
            if self.member(at) == "resolve" and self.value(at + 3) == "(":
                return self.called(at, at + 3)
            of = self.member(at + 2) if self.member(at) == "main" else None
            if self.member(at) == "main" and (of in NODE_OWN or of == "" and self.compared(at, at + 2)):
                return None
            if self.member(at) != "cache" or self.value(at - 1) != "delete":
                return self.say(at, UNWRITTEN, "nobody can read it here")
        if self.asked(at):
            return None
        if name in EVERYTHING:
            member = self.member(at)
            if member == "" and before == "in" and self.text(at - 2):
                # It is only asked whether there is such a thing.
                return None
            if member in GLOBALS or member == "process":
                self.say(at, member, GLOBALS.get(member, HANDED))
            elif member is None or member in EVERYTHING or (
                    member == "" and not self.is_own(at) and not self.gives(at)):
                self.say(at, name, "gives what is not named here")
            return None
        if name in self.bound and not self.defines(at):
            for module in self.meant(at):
                self.used(at, module)
            if name not in GLOBALS or self.is_own(at):
                return None
        if name in GLOBALS and not self.is_own(at) and not self.defines(at):
            self.say(at, name, GLOBALS[name])
        return None

    def used(self, at, module):
        """Judges what is used of a module at the name that stands for it."""
        end = at
        while self.value(end + 1) in (".", "?.") and self.value(end + 2) == "default":
            end += 2
        member = self.member(end)
        if self.value(at + 1) == "=" and self.value(at + 2) != "=":
            # It is given a value here.
            return
        self.unused.pop((self.value(at), module), None)
        plain = module.removeprefix("node:")
        if member in PROMISED and self.leads(module):
            # It is a promise of the module, whose uses are not followed.
            self.say(at, plain, HANDED)
        elif member:
            if member != "getBuiltinModule":
                self.judge(at, module, member)
        elif member == "" and self.value(at - 1) == "=" and self.value(at - 2) == "}" and (
                self.value(end + 1) not in ("(", "[")):
            self.taken(at, module, self.parted(at - 1))
        elif plain != "test" or self.value(end + 1) != "(":
            why = "gives what is not named here" if member is None else HANDED
            listed = of_node(f"{module}\0", self.packages)
            self.say(at, plain, listed[1] if listed and "`packages`" in listed[1] else why)


def node(text, packages, markup=True):
    """Returns what is reported, and the files that it loads."""
    script = Script(text.removeprefix("\ufeff") if not text.startswith("#!") else "//" + text, packages, markup)
    return script.read(), script.files


# --- The files ---

def language(root, name):
    """Returns the language of a file, by its ending or its first line."""
    known_ = SOURCES.get(pathlib.PurePath(name).suffix)
    if known_ or pathlib.PurePath(name).suffix or not (root / name).is_file():
        return known_
    with open(root / name, "rb") as file:
        found = PROGRAMS.match(file.readline(200))
    return found and ("python" if found[1] else "node")


def beside(name, given):
    """Returns the files that `given`, as a script names it, may be from the file `name`."""
    whole = posixpath.normpath(posixpath.join(posixpath.dirname(name), given))
    stem, end = posixpath.splitext(whole)
    # TypeScript names what a file becomes.
    of = {".js": (".ts", ".tsx"), ".jsx": (".tsx",), ".mjs": (".mts",), ".cjs": (".cts",)}.get(end, ())
    endings = [one for one, of_ in SOURCES.items() if of_ == "node"] + [".json", ".node"]
    return [whole, *(stem + one for one in of), *(whole + one for one in endings),
            *(posixpath.join(whole, "index" + one) for one in endings)]


def meant(files, names):
    """Returns those of `files` that a load may mean: the first that is there. An ending
    that only some loaders add, such as `.mjs`, leaves the next one possible."""
    there = [one for one in files if one in names]
    some = (".mjs", ".cjs", ".mts", ".cts")
    sure = (at for at, one in enumerate(there, 1) if one == files[0] or not one.endswith(some))
    return there[:next(sure, len(there))]


def gives(text, name):
    """Returns whether the `__init__.py` with this text may have `name` itself, and not
    only as the module of that name beside it."""
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if node.name in (name, "__getattr__"):
                return True
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store) and node.id == name:
            return True
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            beside_ = isinstance(node, ast.ImportFrom) and node.level and not node.module
            for one in node.names:
                own = one.asname or one.name.split(".")[0]
                if one.name == "*" or own == name and not (beside_ and one.name == name):
                    return True
    return False


def imported(name, text, tops, called, has):
    """Returns the line, the name and the possible files of each import in Python that
    may be of the project's own, those of the calls in `called` included. `has` says
    whether an `__init__.py` has a name itself."""
    found = [(node.lineno, node.level, node.module, [one.name for one in node.names])
             for node in ast.walk(ast.parse(text)) if isinstance(node, ast.ImportFrom)]
    found += [(node.lineno, 0, one.name, [""]) for node in ast.walk(ast.parse(text))
              if isinstance(node, ast.Import) for one in node.names]
    found += [(line, len(given) - len(given.lstrip(".")), given.lstrip("."), [""]) for line, given in called]
    all_ = []
    for line, level, module, names in found:
        up = posixpath.normpath(posixpath.join(posixpath.dirname(name), *[".."] * (level - 1)))
        for one in names:
            files = []
            for top in [up] if level else tops:
                # What is imported is a module, or something in one.
                path = posixpath.normpath(posixpath.join(top, (module or "").replace(".", "/")))
                if one:
                    files += [posixpath.normpath(posixpath.join(path, one + end)) for end in (".py", "/__init__.py")]
                init = posixpath.normpath(path + "/__init__.py")
                files += [path + ".py"] if module else []
                files += [init] if not one or has(init, one) else []
            whole = ".".join(filter(None, (module, one)))
            all_.append((line, "." * level + whole, files, bool(level)))
    return all_


class Handed:
    """What the files of the project in Python import and so hand on to each other, of
    the modules that are harmless but for some members, and of what loads others."""

    def __init__(self, root, names, tops):
        self.root, self.names, self.tops, self.read = root, names, tops, {}

    def imports(self, name):
        """Returns what the file imports outside its functions and classes: each name
        with how far up it is from, its module and its name there."""
        if name not in self.read:
            found, todo = self.read.setdefault(name, []), []
            try:
                todo = [ast.parse((self.root / name).read_text(encoding="utf-8"))]
            except (OSError, SyntaxError, ValueError):
                pass  # it is reported where it is read
            while todo:
                node = todo.pop()
                if isinstance(node, ast.Import):
                    found += [(one.asname or one.name.split(".")[0], 0, one.name if one.asname else one.name.split(".")[0], "")
                              for one in node.names]
                elif isinstance(node, ast.ImportFrom):
                    found += [(one.asname or one.name, node.level, node.module or "", one.name) for one in node.names]
                elif not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
                    todo += ast.iter_child_nodes(node)
        return self.read[name]

    def __call__(self, name, level, module, wanted, seen=()):
        """Returns what `wanted`, or each name for `*`, of a module is that the file
        `name` may import: a name with the module or the loader that it stands for."""
        if level:
            above = [posixpath.normpath(posixpath.join(posixpath.dirname(name), *[".."] * (level - 1)))]
        else:
            above = self.tops
        found, path = {}, module.replace(".", "/")
        for top in above:
            for end in ("/__init__.py", ".py") if path else ("/__init__.py",):
                file = posixpath.normpath(posixpath.join(top, path) + end)
                if file not in self.names or file in seen:
                    continue
                for here, up, of, one in self.imports(file):
                    if one != "*" and wanted not in (here, "*"):
                        continue
                    full = ".".join(filter(None, (of, one)))
                    if not up and one != "*" and (full in PYTHON_MEMBERS or full in LOADERS or full == "importlib"):
                        found[here] = full
                    elif one:
                        inner = self(file, up, of, wanted if one == "*" else one, (*seen, file))
                        found.update(inner if one == "*" else {here: inner[one]} if one in inner else {})
        return found


def leaves(value):
    """Returns each text in a value of JSON."""
    if isinstance(value, str):
        return [value]
    parts = value.values() if isinstance(value, dict) else value if isinstance(value, list) else ()
    return [one for part in parts for one in leaves(part)]


def installed(name, text, names, apart, built):
    """Returns what `package.json` starts or gives that is not read here, each with why,
    the name of the package, and the folders of `built` that it needs."""
    try:
        package = json.loads(text)
    except ValueError as error:
        return [("the file", f"can't be read: {error}")], None, set()
    # One that is private is never installed from elsewhere.
    if not isinstance(package, dict) or package.get("private") is True:
        return [], None, set()
    folder, found, needed = posixpath.dirname(name), [], set()
    scripts = package.get("scripts") or {}
    found += [(f"scripts.{one}", "runs where the package is installed") for one in AT_INSTALL if one in scripts]
    if posixpath.join(folder, "binding.gyp") in names and "install" not in scripts:
        found.append(("binding.gyp", "runs where the package is installed"))
    folders = package.get("directories")
    programs = folders.get("bin") if isinstance(folders, dict) else None
    entries = [("bin", one) for one in leaves(package.get("bin"))]
    entries += [("bin", programs.rstrip("/") + "/*")] if isinstance(programs, str) else []
    entries += [(key, one) for key in ("main", "module", "browser", "exports") for one in leaves(package.get(key))]
    for key, one in dict.fromkeys(entries):
        path = posixpath.normpath(posixpath.join(folder, one))
        # A declaration of types loads nothing, and neither does data.
        if path.endswith((".d.ts", ".d.mts", ".d.cts", ".json", ".css")):
            continue
        files = entry(path, names, key == "bin")
        source = next((of for of in built if not files and path.startswith(of)), None)
        if source:
            needed.add(source)
            files = entry(posixpath.normpath(built[source] + path[len(source):]), names, False)
        tests = [file for file in files if file in apart]
        if tests:
            found.append((f"{key} {one}", f"is {tests[0]}, which is left out as a test"))
        elif not files and not source and not path.endswith(".node"):
            found.append((f"{key} {one}", "is not here: `built` says what it is built from"))
        elif not files or not all(names[file] for file in files):
            found.append((f"{key} {one}", UNREAD))
    return found, package.get("name"), needed


def entry(path, names, exact):
    """Returns the files that an entry of a package is, by its path or a pattern."""
    if "*" in path:
        # A star of npm's stands for folders too.
        whole = re.compile(".*".join(map(re.escape, path.split("*"))))
        return [one for one in names if whole.fullmatch(one) and not one.endswith((".json", ".css", ".md"))]
    return [one for one in [path] if one in names] if exact else meant(beside("", path), names)


# --- The check ---

def matches(name, pattern):
    """Returns whether a pattern names a file, a folder ending in `/` all in it."""
    parts = re.split(r"(\*\*/|\*)", pattern)
    text = "".join({"**/": "(?:.*/)?", "*": "[^/]*"}.get(part, re.escape(part)) for part in parts)
    return re.fullmatch(text + (".*" if pattern.endswith("/") else ""), name)


def settings(root):
    """Returns the project's rules, and what is wrong with them."""
    file = root / "checks" / "source" / "modules.json"
    rules = json.loads(file.read_text(encoding="utf-8")) if file.exists() else {}
    if not isinstance(rules, dict) or set(rules) - {"allow", "packages", "tests", "built"}:
        sys.exit("modules.json has allow, packages, tests and built, and nothing else")
    allow, packages = rules.get("allow", {}), rules.get("packages", {})
    wrong = []
    for name, entry in allow.items():
        whole = isinstance(entry, dict) and set(entry) == {"times", "why"} and type(entry["times"]) is int
        if not whole or entry["times"] < 1:
            sys.exit(f"modules.json: {name} needs its times, a number, and its why")
        if not isinstance(entry["why"], str) or not entry["why"].strip():
            wrong.append(f"modules.json allows {name} without a reason")
    for name, why in packages.items():
        if not isinstance(why, str) or not why.strip():
            wrong.append(f"modules.json lists the package {name} without a reason")
    built = rules.get("built", {})
    if not all(isinstance(one, str) and one.endswith("/") for pair in built.items() for one in pair):
        sys.exit("modules.json: built names folders, each with a / at its end")
    return allow, packages, rules.get("tests", []), built, wrong


def main():
    if sys.argv[1:] == ["--list"]:
        print(json.dumps({"python": PYTHON, "node": NODE, "globals": GLOBALS,
                          "harmless": {"python": PYTHON_HARMLESS, "node": NODE_HARMLESS}}, indent=2))
        return 0
    if sys.argv[1:]:
        sys.exit(__doc__)
    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], check=True,
                         capture_output=True, text=True).stdout.strip()
    root = pathlib.Path(top)
    listed = subprocess.run(["git", "-C", top, "ls-files", "-z", "--cached", "--others",
                             "--exclude-standard"], check=True, capture_output=True)
    names = sorted(filter(None, listed.stdout.decode().split("\0")))
    allow, packages, tests, built, problems = settings(root)
    # Only beside a manifest is a folder of that name sure to hold no part of a package.
    tops = {""} | {name[:-len(one)] for name in names for one in MANIFESTS if pathlib.PurePath(name).name == one}
    left = {pattern: 0 for pattern in tests}
    uses, seen, count = {}, set(), 0

    within = [one.rstrip("/") for top in tops for one in (top, top + "src/")]
    handed = Handed(root, names, within)

    def read(name, text, of):
        used = set()

        class Listed(dict):
            def __contains__(self, name):
                used.add(name) if dict.__contains__(self, name) else None
                return dict.__contains__(self, name)

        if of == "python":
            found, files = python(text, Listed(packages), functools.partial(handed, name))
        else:
            # In TypeScript alone a type may stand where JSX begins.
            found, files = node(text, Listed(packages), not name.endswith((".ts", ".mts", ".cts")))
        return found, files, used

    def has(path, name):
        """Returns whether an `__init__.py` of the project has a name itself."""
        try:
            return path in names and gives((root / path).read_text(encoding="utf-8"), name)
        except (OSError, SyntaxError, ValueError):
            # It is reported where it is read.
            return True

    names = {name: language(root, name) for name in names}
    apart, loads, manifests = set(), [], []
    for name, of in names.items():
        path = root / name
        if name.startswith("checks/"):
            # The checks themselves start git.
            apart.add(name)
            continue
        named = [pattern for pattern in tests if of and matches(name, pattern)]
        for pattern in named:
            left[pattern] += 1
        if named or any(name.startswith(top) and TESTS.match(name[len(top):]) for top in tops):
            apart.add(name)
            continue
        if not path.is_file():
            continue
        if path.name == "package.json":
            manifests.append((name, path.read_text(encoding="utf-8")))
        if not of:
            continue
        count += 1
        try:
            text = path.read_text(encoding="utf-8")
            found, files, used = read(name, text, of)
        except (Unread, UnicodeDecodeError) as error:
            problems.append(f"{name}:{getattr(error, 'line', 1)}: it can't be read: {error}")
            continue
        seen |= used
        for line, what, why in sorted(found):
            uses.setdefault(f"{name}: {what}", []).append((line, what, why))
        if of == "python":
            loads += [(name, *one) for one in imported(name, text, within, files, has)]
        else:
            loads += [(name, line, given, meant(beside(name, given), names), True) for line, given in files]
    needed = set()
    for name, text in manifests:
        found, package, of = installed(name, text, names, apart, built)
        needed |= of
        for what, why in found:
            # The compiled addon of a package that may be loaded.
            if what.endswith(".node") and package in packages:
                seen.add(package)
            else:
                uses.setdefault(f"{name}: {what}", []).append((1, what, why))
    problems += [f"modules.json says what {one} is built from, which no package needs"
                 for one in built if one not in needed]
    for name, line, given, files, is_near in loads:
        targets = [one for one in files if one in names]
        tests_ = [one for one in targets if one in apart]
        if tests_:
            why = f"is {tests_[0]}, which is left out as a test"
        elif is_near and not (targets and all(names[one] or one.endswith(".json") for one in targets)):
            why = UNREAD
        else:
            continue
        uses.setdefault(f"{name}: {given}", []).append((line, given, why))
    for key, found in uses.items():
        file = key.split(": ")[0]
        if key not in allow:
            problems += [f"{file}:{line}: uses {what}: {why}" for line, what, why in dict.fromkeys(found)]
        elif len(found) != allow[key]["times"]:
            lines = ", ".join(str(line) for line, _, _ in found)
            problems.append(f"{file}: uses {found[0][1]} {len(found)} times, at {lines}, and "
                            f"modules.json allows {allow[key]['times']}")
    problems += [f"modules.json allows {one}, which nothing uses" for one in allow if one not in uses]
    problems += [f"modules.json lists the package {one}, which nothing loads" for one in packages if one not in seen]
    problems += [f"modules.json leaves out {one}, which names no source" for one, hits in left.items() if not hits]
    if not count:
        problems.append("no source in Python or JavaScript was found")
    for problem in problems:
        print(problem, file=sys.stderr)
    if not problems:
        print(f"{count} files use nothing that goes around the library")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
