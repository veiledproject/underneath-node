<!-- What this changes and why. Link the issue it fixes, if there is one. -->

The rules every change follows are in
[CONTRIBUTING.md](https://github.com/veiledproject/underneath-node/blob/main/CONTRIBUTING.md#rules).

- [ ] `npm run check` passes and, after a change in `native/` or `xtask/`,
      the Cargo commands that CONTRIBUTING.md lists.
- [ ] Nothing of the application's leaves the machine outside Tor or is looked
      up on it, and every step outside Tor goes through the gate.
- [ ] A module that follows one of Node's keeps its shape. A new difference is
      listed in the guide's "Moving code over".
- [ ] A change to how a session behaves is in `TestSession` too, and a test
      covers both.
- [ ] The documentation and the examples match the change, and a change that a
      user of the last release would notice has a line in `CHANGELOG.md`.
