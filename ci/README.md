# The platforms, and how each is built and tested

The package ships an addon for eleven platforms. `platforms.json` lists them by
the names of their packages in `npm/`, and the pipeline reads it. macOS and
Windows are built and tested on machines of their own. Every Linux platform is
built and tested in containers, by the command here, the same way on any machine
with Docker as in CI.

```text
ci/
├── platforms.json          every platform: its Rust target, its runner on GitHub,
│                           whether that emulates it, and whether a pull request runs it
├── linux.ts                the command: npm run linux
├── test.sh                 what it runs in a container to test
├── base/Dockerfile         what is shared: the image that builds, and the proof's
├── linux-x64-gnu/Dockerfile        ┐
├── linux-arm64-gnu/Dockerfile      │
├── linux-arm-gnueabihf/Dockerfile  │ the systems that each platform
├── linux-ppc64-gnu/Dockerfile      │ is tested on: Node's official
├── linux-s390x-gnu/Dockerfile      │ images, unchanged
├── linux-x64-musl/Dockerfile       │
└── linux-arm64-musl/Dockerfile     ┘
```

## Build and test a platform

After `npm ci`, with Docker running:

```sh
npm run linux                              # the platforms, and what each is tested on
npm run linux build linux-s390x-gnu        # the addon, into dist/native
npm run pack:platform linux-s390x-gnu      # its package, into packs/
npm run linux test linux-s390x-gnu         # the package, on each line of Node.js
npm run linux test linux-s390x-gnu node26  # or on one
```

`pack:platform` needs Rust on your machine, since it collects the licences of the
crates. The tests are of the package itself, installed where npm installs it, in a
container with no network.

A processor that your machine does not have is emulated. Docker Desktop brings
the emulators. On Linux, `npm run linux emulators` adds them to the kernel, for
every container, until the machine restarts.

## What is the same for every platform

|                   |                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| The build         | The image `build` of `base/`, with Zig as the C compiler and linker. It builds for every platform, on x64 or arm64 |
| The C library     | glibc 2.17 at most, which `checks/release/linked.py` holds every addon to, or musl                                 |
| The lines tested  | The oldest Node.js that is supported, 22.19.0, and the newest 24 and 26. armv7 has 22 alone: Node.js stopped there |
| The system tested | With glibc, the oldest Debian that Node's image of 22.19.0 has, and Debian 13 for later lines. With musl, Alpine   |
| The tests         | All of them, and on Node.js 26 once more under the permission lock                                                 |

`test/workflows.test.ts` holds the folders to this: a folder for each package, the
same lines in each, one release of each line, and nothing added to an image.

## Change something

- **Update an image.** Dependabot proposes it, for every folder at once. By hand, change
  the tag and the digest in each: `python3 checks/source/pinned.py` finds a tag with two
  digests.
- **Update Zig or cargo-zigbuild.** They are in `base/Dockerfile`, where Dependabot does
  not see them. Look for a newer release before each release of the package.
- **Take a new line of Node.js.** Add its `FROM` to each folder, and the line to
  `test/workflows.test.ts`.
- **Add a Linux platform.** Add its package in `npm/`, its row in `platforms.json`, its
  target to `napi.targets` in `package.json` and to `base/Dockerfile`, and its folder here.
