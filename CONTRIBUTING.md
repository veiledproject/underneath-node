# Contributing to Underneath for Node.js

| To                                              | Read                                                                         |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| Report a fault, ask, or propose a change        | [Taking part](#taking-part)                                                  |
| Build it and run its checks                     | [Building](#building), [Checks](#checks)                                     |
| Write a change                                  | [Rules](#rules), [Tests](#tests), [Commit messages](#commit-messages)        |
| Take a new release of Underneath                | [The coverage of the core's interface](#the-coverage-of-the-cores-interface) |
| Understand or change the proof                  | [The traced proof](#the-traced-proof)                                        |
| Know what a version number promises, or set one | [Versions](#versions)                                                        |

Underneath for Node.js brings Underneath, the networking library for Rust,
to Node.js. The repository holds two parts:

- `native/`: a Rust crate, built as a Node-API addon with napi-rs, over
  Underneath taken from crates.io;
- `src/`: the TypeScript package, which loads the addon and gives Node.js
  its interface.

## Taking part

- **A vulnerability** is reported in private, as [SECURITY.md](SECURITY.md)
  says, and never in an issue.
- **A fault** goes into an
  [issue](https://github.com/veiledproject/underneath-node/issues), with the
  shortest program that shows it. A question may go there too. There may be no
  answer.
- **Discuss first, in an issue,** a change to the interface or to a default,
  a new dependency, a new platform, and anything that would go outside Tor.
  Send a small fix or a correction of a document as a pull request at once.
- **A fault in what Underneath itself does** is fixed in
  [its repository](https://github.com/veiledproject/underneath). This package
  carries no changed copy of it.

**In review,** a maintainer reads the change against [the rules](#rules) below,
its tests and the documents, and CI has to pass. A change to the interface shows
in `api/report.md`, which is read as part of the change. Expect to be asked
for a test that fails without the change.

**Where a document, a test and the code disagree,** find out which is wrong.
Correct a description that is inaccurate. Fix code that breaks a promise of the
documents, and never weaken the promise to fit the code. If the disagreement
shows a vulnerability, report it in private. Change the documents in the same
pull request as the code that makes them untrue, and add a line to
`CHANGELOG.md` for what a user of the last release would notice.

The Veiled Project's [code of conduct](https://github.com/veiledproject/.github/blob/main/CODE_OF_CONDUCT.md) applies here.

## Building

The package runs on the users' range, Node.js 22.19 or later on the 22
line, or 24 or later. Development needs Node.js 26: `npm run check` runs
the examples and the guide's code as they are, `await using` among them,
and the development tools need a recent Node.js.

You need Node.js 26, npm, Python 3.11 or later as `python3`, which
some of the checks are written in, the Rust toolchain that
`rust-toolchain.toml` names, which `rustup` installs by itself, and a C
compiler and linker for the platform, for the C code the addon's
dependencies build, SQLite and liblzma among them: Xcode's command line
tools on macOS, `gcc` or `clang` on Linux, and Visual Studio's C++ build tools on Windows. The
checks of the addon also need `cargo-deny` (`cargo install --locked
cargo-deny`).

```sh
npm ci
npm run build:native   # the addon for this machine, into dist/native
npm run link:native    # where npm would install it, so the package loads it
npm run build          # the TypeScript, into dist
```

## Checks

```sh
npm run check   # needs Node.js 26
```

This runs every check, and a change is not done until it passes. While you
work, run the tests of what you change, which take seconds:

```sh
node --import ./test/setup.ts --test test/net.test.ts test/net-lifecycle.test.ts
```

What to run after a change, before the full check:

| You changed                             | Run                                                                                 | Takes                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------- |
| A module in `src/`                      | its tests, as above, then `npm test`                                                | seconds                               |
| How the package loads or connects       | `npm run test:locked` as well                                                       | seconds                               |
| The interface                           | `npm run build`, `npm run api`, `npm run coverage`                                  | seconds                               |
| A document, an example or a doc comment | `npm run documents`, `npm run build`, `npm run doctest`, `npm run docs`             | under a minute                        |
| `native/`                               | its [Cargo commands](#the-addon-and-xtask), `npm run build:native`, then `npm test` | minutes, for the build                |
| `ci/`, or what a Linux platform runs    | `npm run linux build` and `npm run linux test` for it, [as below](#linux-platforms) | minutes, longer where it is emulated  |
| `xtask/`, `native/deny.toml`            | [the commands for them](#the-addon-and-xtask)                                       | seconds, once built                   |
| How a session connects, or `proof/`     | `npm run proof` for the scenarios it touches                                        | minutes, through the live Tor network |

CI runs the same checks: the tests in each platform's job, of the package
built for that platform, and the others once, as `npm run check:static`. A
pull request is built and tested on one platform for each of Linux, macOS
and Windows, and `main` on every platform. The steps of `npm run check`:

| Step                          | What it does                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| `format:check`                | Prettier; `npm run format` rewrites the files                                                     |
| `build`                       | the package's JavaScript and declarations                                                         |
| `lint`                        | ESLint with typescript-eslint's strict, type-aware rules, and the package's own                   |
| `typecheck`, `typecheck:next` | TypeScript 6, the project's compiler, and TypeScript 7 as a second check                          |
| `typecheck:types`             | the type tests, the examples and the proof's programs, against the build                          |
| `api:check`                   | `api/report.md` against the interface the build gives; `npm run api` rewrites it                  |
| `coverage`                    | `api/coverage.json` against the interface the core publishes, and its names against the package's |
| `test`                        | the tests, with coverage                                                                          |
| `doctest`                     | every example typechecked, and run in memory unless it is marked `no-run`                         |
| `documents`                   | every document's links, headings and code blocks, the skill's form, and what npm packs            |
| `source`                      | what in the source could go around Underneath, and that images, actions and downloads are pinned  |
| `docs`                        | the API reference, which fails on an export without a doc comment                                 |
| `package:check`               | publint and "Are the types wrong", on the package as npm receives it                              |
| `unused`                      | Knip: unused files, exports and dependencies                                                      |

A change to the interface changes `api/report.md`: run `npm run api` and
commit the report with the change, which review then sees.

`npm run test:locked` runs the tests under Node's permission model with no
network permission, as an application locked with
`node --permission --allow-addons` runs. It needs Node.js 25 or later,
where the permission model covers the network.

### The addon and xtask

The addon is checked with `cargo fmt`, `cargo clippy -- -D warnings`,
`cargo deny` and `cargo test` in `native/`. CI runs these in a job of
their own, with a search for `unsafe` in the addon's Rust files, and the
same but `cargo deny` in `xtask/`.

`xtask/` is a small Rust program that looks at the package from outside, and
no part of it. After a change to `native/deny.toml` or to `xtask/`, run
these, on Linux or macOS:

```sh
cargo run --manifest-path xtask/Cargo.toml -- crates   # the addon bans every crate that could go around Underneath
cargo test --manifest-path xtask/Cargo.toml            # its tests, the reader of the proof's record among them
```

### Linux platforms

The addon for every Linux platform is built and tested in containers, the same
way on any machine with Docker as in CI, a processor that the machine does not
have included:

```sh
npm run linux                            # the platforms, and what each is tested on
npm run linux build linux-s390x-gnu      # the addon
npm run pack:platform linux-s390x-gnu    # its package
npm run linux test linux-s390x-gnu       # the tests of the package, on each line of Node.js
```

[ci/README.md](ci/README.md) describes the images, and how to add a platform or
update one.

## The coverage of the core's interface

Underneath publishes its interface as `interface.json` in its crate: its
features as groups, and each public item with a digest that changes
whenever the item does. `api/coverage.json` accounts for it. Each group
that is not Rust's own is `offered`, `omitted` with the reason, or
`planned`. Each item of an offered or planned group has an entry by its
path: `offered` with the package's member that covers it, `omitted` with
a reason that holds in Node.js, or `planned` with what the package would
need, and the `digest` of the item when that decision was last reviewed.

`npm run coverage` checks the file against the `interface.json` of
exactly the core version the addon is built on, which Cargo downloads.
`python3 checks/source/interface.py binding api/coverage.json <interface.json>`
checks against another file, such as one from the core's development, and
`python3 checks/source/interface.py changes <old> <new>` lists what differs
between two. `npm run coverage` also fails when an entry
says that the package offers a name that it does not have. The check lists the
planned entries, and fails when the core:

- adds a group, or an item to an offered or planned group: the group or
  item has no entry;
- removes a group or an item: an entry names what no longer exists;
- changes an item: its signature, its kind, its group, the systems it
  exists on, or its behaviour, which the core marks by raising the
  item's revision. The entry's digest is then not the item's.

After taking a core release whose check fails:

1. Read what changed: the core's changelog, and the item in
   `interface.json` and in the core's documentation.
2. Decide each item. Adapt the package where the change reaches it, or
   write why not. Give a new item its entry; delete the entry of an item
   that is gone, and any part of the package that served only it.
3. Write the item's new digest with `python3 checks/source/interface.py
binding api/coverage.json crate:underneath:native/Cargo.toml --accept
<path>...`, which takes the digest from the core's file. It writes only entries that
   already hold a decision, and refuses the rest. Name each item you
   reviewed: no command accepts every item at once, since each digest
   stands for a review.
4. Run `npm run check`, and commit the decisions with the changes they
   need.

A group omitted as a whole, such as the blocking interface, needs no
entries for its items. When a group's decision changes, its items gain or
lose their entries with it.

## The traced proof

```sh
npm run proof           # every scenario
npm run proof onion     # the scenarios whose names contain "onion", and the control
```

The proof shows at run time that a Node.js program using the package
reaches nothing outside Tor. It needs Docker and the network, and it is
the one check that reaches the live Tor network: CI runs it nightly, on
demand and before every release, and `npm run check` never does. It runs
in a Linux container (the stage `proof` of `ci/base/Dockerfile`), with the checkout mounted
read-only: the addon and the package are built, packed with `npm pack`,
and installed into a scratch project as npm installs them, the addon in
its platform package. Before a release, it installs the packs the release
publishes instead, and builds neither. Each scenario in
`proof/scenarios.json` is a program in `proof/programs/` that uses the
package as an application does, run under `strace` with its own home, cache
and temporary folders, and proxy settings that lead nowhere. A scenario
fails on:

- a connection to a public address that is not a Tor relay, to a private
  address it did not name, or to the proxy its environment names;
- a socket that is not TCP, a raw, packet or ICMP socket, or a datagram;
- reading the resolver's files, or connecting to a Unix socket, such as
  a resolver's, or nscd's where it answers, or to port 53 anywhere but a relay;
- reading a file of the user database more than once;
- binding a socket to a public address, to every interface, or to a
  private address it did not name, and listening on anything but a private
  address it named. A TCP socket bound at port 0 to one address passes until
  it listens or connects, since it reaches nothing: Underneath binds one to
  learn whether the machine still has a connection's address;
- an `io_uring` instance, whose operations `strace` cannot see;
- opening a device that makes a network interface, or having the kernel look
  a name up;
- starting a program;
- a call or a line the reader cannot parse, a stream socket that is not
  TCP, or an open whose path the record does not show, none of which is
  ever taken for harmless;
- a record that is incomplete, an exit with an error, or a run that takes
  longer than it may, 20 minutes unless `scenarios.json` says more;
- a file left in its home, cache or temporary folder, or in `/dev/shm`,
  other than the kept state of a session that keeps one, or a folder
  there it cannot read;
- the program not printing that it passed, or connecting to no relay but
  ones that refused it at once.

A relay is one the Tor Project's Onionoo service lists, or one of the
relays the client may reach before it has a directory, which Underneath
gives. `xtask/src/traces/` runs the scenarios and reads the record, and
its tests run offline, with `cargo test --manifest-path xtask/Cargo.toml`.
What the rules would otherwise catch is allowed in `proof/scenarios.json`,
with its reason where the rules ask for one. The `idle` scenario, which loads the package and connects
nowhere, shows what Node.js does on its own. The proof also runs a control,
a program that goes around Tor, and fails unless that is caught.

What the record shows is where each socket of the program tried to
connect, bind and send, and the proof is as strong as that:

- A connection to an address that is also a relay's, at a relay's
  port, cannot be told apart from the Tor client's own, and passes; so
  would a name the program reaches through Tor that resolves to a
  relay's address and port. A scenario that names a public address it
  reaches through Tor fails if that address is a relay's.
- That a scenario used Tor rests on its program, which checks what it
  reached through Tor, such as a page or a peer's reply, before it
  prints that it passed. The record adds only that the client connected
  to a relay without being refused at once.
- The reader follows every thread and process (`strace -f`), keeps the
  descriptors of each process apart, and fails on what it cannot read.
  Unix sockets the program binds or listens on are not checked, since
  the network cannot reach them. What Node.js does on its own at
  startup is allowed in `proof/scenarios.json`, not by comparing with a
  separate run.
- The folders inspected are the scenario's home, cache and temporary
  folders, and the new names at the top of `/dev/shm`.

## Tests

A fix comes with a test that fails without it, and a new option, event or error
code with a test of what it does. A change to how a session behaves is made in
`TestSession` too, with a test that runs both. A change to the text of a
document needs none.

The tests cover this package's surface: the loader, the addon's interface,
and everything the TypeScript layer adds. Underneath's own guarantees are
proved and tested in Underneath's repository, and are not repeated here.
On `main` they run on every platform the package ships for.

## Rules

- **Nothing of the application's leaves outside Tor.** The package opens
  no socket and looks up no name itself. Every connection goes through
  Underneath. The source may import `node:net`, `node:dgram`, `node:dns`
  and `node:dns/promises` for their types only, and never load them
  dynamically, which lint enforces. `checks/source/modules.py` finds the rest
  of what could go around Underneath, such as `fetch`, `node:child_process`
  or a module loaded by a name put together at run time. Each use that is
  right is in `checks/source/modules.json`, with its count and the reason:
  read the code before you add one. The one exception to the types is
  `src/ip.ts`, which takes `isIP`, `isIPv4` and `isIPv6` from `node:net`:
  they parse a string and reach nothing.
- **Node's networking is never changed** unless the application asks.
- **Node's conventions only.** No Rust name, type or error text reaches a
  user.
- **No `unsafe` of our own** in `native/`: only what napi-rs generates.
- **One copy, ES modules only,** which CommonJS loads through
  `require(esm)`. No top-level `await`.
- **Tests pass with no network.**

## Commit messages

The first line is `area: what the change does`, in the imperative,
lowercase after the colon, with no full stop and within about 72
characters. The body says why, where the first line does not.

The areas are `native`, `loader`, `net`, `dgram`, `tls`, `http`, `http2`,
`dns`, `fetch`, `onion`, `session`, `testing`, `docs`, `tests`, `proof`,
`ci` and `deps`. A change to `checks/` is of `tests`, and one to `xtask/` of
`proof`. A change to the whole package, such as a release, names
none: `Release 0.1.0`.

## Versions

The package's version is its own. It follows
[Semantic Versioning](https://semver.org/) for the package's interface,
and Underneath's version does not set it. Every release is numbered by
these rules alone.

**What counts as breaking.** The interface is the exports of the
package's entry points, the ones `package.json` lists under `exports`,
and the types reachable from them, together with the behaviour the guide
and the reference document. `api/report.md` records more than that, such
as the addon's interface and internal helpers; the rest is recorded only
to catch drift, and changing it breaks nothing. A release breaks it when it:

- removes or renames an export, a member, an option, an event or an
  error code;
- narrows a type the package accepts, or widens one it returns;
- changes a default or a documented behaviour;
- drops a supported Node.js line or platform.

Anything else breaks nothing: fixes, additions, and a new release of
Underneath that leaves the interface as it was.

**Which number rises.**

| The release                                | Before 1.0            | From 1.0              |
| ------------------------------------------ | --------------------- | --------------------- |
| breaks the interface                       | minor (0.1.4 → 0.2.0) | major (1.4.2 → 2.0.0) |
| adds to it                                 | patch (0.1.4 → 0.1.5) | minor (1.4.2 → 1.5.0) |
| only fixes, or only takes a new Underneath | patch                 | patch                 |

The rules apply in the same way whatever the change comes from. When
Underneath releases a new version, the package takes it in its next
release, and that release is numbered by what it changes here: a new
major or minor of Underneath whose changes the package absorbs is a
patch here, and a patch of Underneath that forces a change in the
interface is a breaking release here. A security fix in Underneath is
released here as a patch at once, with nothing else waiting on it.

**The core is always named.** Each release states the exact version of
Underneath its addon is built on:

- `package.json` names it under `underneath.core`, and `native/Cargo.toml`
  requires exactly that version; a test holds the two to `native/Cargo.lock`;
- `version.core` reports it at run time, and `npm view underneath@<version>
underneath.core` shows it before installing;
- its `CHANGELOG.md` entry opens with "Built on Underneath X.Y.Z.", and the
  release gate refuses a release whose entry names any other version. The
  gate is `scripts/release-check.ts`, after `checks/release/ready.py`, which
  checks the tag, the versions, the changelog's date and the dependencies;
- the GitHub release's title names it.

**The links of the documents** in the package, and of the comments in `src/`, lead
to the tag of the version, so a reader of a release sees the files of that
release. The commit that sets the version writes them:

```sh
python3 checks/source/documents.py --release && npx prettier --write README.md docs examples skills
```

`npm run documents` fails on a link to another version or to `main`.

**The platform packages** carry the package's version exactly, since
each one's addon holds this package's own code as well as Underneath's;
`underneath` requires them at that version, and the release gate checks
it.

## Licence

By contributing, you agree that your contributions are licensed under
the MIT licence, as the project is.
