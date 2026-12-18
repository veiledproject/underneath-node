// The check of api/coverage.json against the core's interface fails where
// the package no longer accounts for it: a group or an item the core adds,
// one it removes, one it changes, and an entry that says nothing. `--accept`
// writes a digest only into an entry a person has decided.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  accept,
  type Coverage,
  coverageProblems,
  type Interface,
  type ItemEntry,
  plannedLines,
} from '../scripts/coverage.ts';

/** A small interface: two groups the package offers, one it leaves out, one of Rust's own. */
function published(): Interface {
  return {
    format: 1,
    groups: [
      { id: 'session', rust_only: false },
      { id: 'names', rust_only: false },
      { id: 'blocking', rust_only: false },
      { id: 'rust_runtime', rust_only: true },
    ],
    items: [
      { path: 'Session', group: 'session', digest: '0000000000000001' },
      { path: 'Session::close', group: 'session', digest: '0000000000000002' },
      { path: 'Session::stop', group: 'session', digest: '0000000000000003' },
      { path: 'names::lookup', group: 'names', digest: '0000000000000004' },
      { path: 'names::lookup_known', group: 'names', digest: '0000000000000005' },
      { path: 'net::blocking::TcpStream', group: 'blocking', digest: '0000000000000006' },
      { path: 'runtime::spawn', group: 'rust_runtime', digest: '0000000000000007' },
    ],
  };
}

/** The coverage that accounts for `published()` exactly. */
function coverage(): Coverage {
  return {
    format: 1,
    groups: {
      session: { offered: ['Session'] },
      names: { offered: ['underneath/dns'] },
      blocking: { omitted: 'Node.js does not block.' },
    },
    items: {
      Session: { offered: 'Session', digest: '0000000000000001' },
      'Session::close': { offered: 'session.close()', digest: '0000000000000002' },
      'Session::stop': { omitted: 'close() covers it.', digest: '0000000000000003' },
      'names::lookup': { offered: 'dns.lookup()', digest: '0000000000000004' },
      'names::lookup_known': { planned: 'an option of dns.lookup()', digest: '0000000000000005' },
    },
  };
}

/** Returns the one problem the check finds, failing if it finds another number. */
function only(problems: string[]): string {
  assert.equal(problems.length, 1, problems.join('\n'));
  return problems[0] ?? '';
}

describe('the coverage check', () => {
  it('passes a coverage that accounts for the interface, and reports what is planned', () => {
    assert.deepEqual(coverageProblems(published(), coverage()), []);
    assert.deepEqual(plannedLines(coverage()), [
      'planned: names::lookup_known: an option of dns.lookup()',
    ]);
  });

  it('fails on an interface format it does not know', () => {
    assert.match(only(coverageProblems({ ...published(), format: 2 }, coverage())), /format 2/);
  });

  it('fails on a group the core adds, and on an entry for a group it removes', () => {
    const added = published();
    added.groups.push({ id: 'quic', rust_only: false });
    assert.match(only(coverageProblems(added, coverage())), /group quic has no entry/);
    const removed = published();
    removed.groups = removed.groups.filter((group) => group.id !== 'blocking');
    removed.items = removed.items.filter((item) => item.group !== 'blocking');
    assert.match(only(coverageProblems(removed, coverage())), /group blocking, which the core no/);
  });

  it('fails on a group entry that says nothing, or is two decisions', () => {
    for (const entry of [{ offered: [] }, { omitted: ' ' }, { omitted: 'a', planned: 'b' }]) {
      const changed = coverage();
      changed.groups['blocking'] = entry;
      assert.ok(
        coverageProblems(published(), changed).some((problem) =>
          problem.startsWith('the entry for the group blocking'),
        ),
        JSON.stringify(entry),
      );
    }
  });

  it('fails on an item the core adds to an offered or planned group', () => {
    const added = published();
    added.items.push({ path: 'Session::pause', group: 'session', digest: '0000000000000008' });
    assert.match(only(coverageProblems(added, coverage())), /core added Session::pause/);
    const planned = coverage();
    planned.groups['session'] = { planned: 'sessions' };
    assert.match(only(coverageProblems(added, planned)), /core added Session::pause/);
  });

  it("needs no entry for an item of an omitted group or of a group of Rust's own", () => {
    const added = published();
    added.items.push(
      { path: 'net::blocking::UdpSocket', group: 'blocking', digest: '0000000000000009' },
      { path: 'runtime::block_on', group: 'rust_runtime', digest: '000000000000000a' },
    );
    assert.deepEqual(coverageProblems(added, coverage()), []);
    const listed = coverage();
    listed.items = {
      ...listed.items,
      'net::blocking::TcpStream': { omitted: 'blocking', digest: '0000000000000006' },
    };
    assert.match(only(coverageProblems(published(), listed)), /needs no entry/);
  });

  it('finds no entry for an item named as a member every object inherits', () => {
    for (const path of ['constructor', 'toString', '__proto__']) {
      const added = published();
      added.items.push({ path, group: 'session', digest: '0000000000000008' });
      assert.match(
        only(coverageProblems(added, coverage())),
        new RegExp(`core added ${path}`),
        path,
      );
      assert.throws(() => accept(added, coverage(), [path]), /has no entry/, path);
    }
    const group = published();
    group.groups.push({ id: 'constructor', rust_only: false });
    assert.match(only(coverageProblems(group, coverage())), /group constructor has no entry/);
  });

  it('fails on an item in a group the interface does not declare, or given twice', () => {
    const undeclared = published();
    undeclared.items.push({ path: 'Quic', group: 'quic', digest: '0000000000000008' });
    assert.match(only(coverageProblems(undeclared, coverage())), /Quic in quic, a group it does/);
    const twice = published();
    twice.items.push({ path: 'Session::close', group: 'session', digest: '0000000000000002' });
    assert.match(only(coverageProblems(twice, coverage())), /Session::close more than once/);
  });

  it('fails on an entry for an item the core removes', () => {
    const removed = published();
    removed.items = removed.items.filter((item) => item.path !== 'Session::stop');
    assert.match(only(coverageProblems(removed, coverage())), /core removed Session::stop/);
  });

  it('fails on an item the core changes, and on an entry with no digest', () => {
    const changed = published();
    changed.items = changed.items.map((item) =>
      item.path === 'Session::close' ? { ...item, digest: 'ffffffffffffffff' } : item,
    );
    assert.match(only(coverageProblems(changed, coverage())), /core changed Session::close/);
    const undigested = coverage();
    undigested.items = { ...undigested.items, 'Session::close': { offered: 'session.close()' } };
    assert.match(only(coverageProblems(published(), undigested)), /no reviewed digest/);
  });

  it('fails on an item entry that says nothing, or is two decisions', () => {
    for (const entry of [
      { digest: '0000000000000002' },
      { offered: '', digest: '0000000000000002' },
      { offered: 'session.close()', omitted: 'no', digest: '0000000000000002' },
    ]) {
      const changed = coverage();
      changed.items = { ...changed.items, 'Session::close': entry };
      assert.equal(coverageProblems(published(), changed).length, 1, JSON.stringify(entry));
    }
  });
});

describe('--accept', () => {
  it('writes the current digest of a decided entry, and leaves the others', () => {
    const changed = published();
    changed.items = changed.items.map((item) =>
      item.path === 'Session::close' ? { ...item, digest: 'ffffffffffffffff' } : item,
    );
    changed.items.push({ path: 'Session::pause', group: 'session', digest: '0000000000000008' });
    const decided = coverage();
    decided.items = { ...decided.items, 'Session::pause': { omitted: 'no pause in Node.js' } };
    const accepted = accept(changed, decided, ['Session::close', 'Session::pause']);
    assert.deepEqual(coverageProblems(changed, accepted), []);
    const items: Record<string, ItemEntry> = accepted.items ?? {};
    assert.equal(items['Session::close']?.digest, 'ffffffffffffffff');
    assert.deepEqual(items['Session::pause'], {
      omitted: 'no pause in Node.js',
      digest: '0000000000000008',
    });
    // The coverage given is not changed.
    const before: Record<string, ItemEntry> = decided.items;
    assert.equal(before['Session::close']?.digest, '0000000000000002');
  });

  it('accepts only the items named', () => {
    const changed = published();
    changed.items = changed.items.map((item) => ({ ...item, digest: 'ffffffffffffffff' }));
    const accepted = accept(changed, coverage(), ['Session']);
    assert.equal(coverageProblems(changed, accepted).length, 4);
  });

  it('refuses an item with no entry, or an entry with no decision, and accepts nothing then', () => {
    const added = published();
    added.items.push({ path: 'Session::pause', group: 'session', digest: '0000000000000008' });
    assert.throws(() => accept(added, coverage(), ['Session', 'Session::pause']), /no entry/);
    const undecided = coverage();
    undecided.items = { ...undecided.items, 'Session::pause': {} };
    assert.throws(() => accept(added, undecided, ['Session::pause']), /decide it/);
    undecided.items['Session::pause'] = { planned: ' ' };
    assert.throws(() => accept(added, undecided, ['Session::pause']), /decide it/);
  });

  it('refuses an item the core does not have, one that needs no entry, and no item at all', () => {
    assert.throws(() => accept(published(), coverage(), ['Session::gone']), /no item/);
    assert.throws(
      () => accept(published(), coverage(), ['net::blocking::TcpStream']),
      /needs no entry/,
    );
    assert.throws(() => accept(published(), coverage(), []), /at least one/);
  });
});

describe('api/coverage.json', () => {
  it('decides every item it lists, with a digest of the right form', () => {
    const file = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'api', 'coverage.json'), 'utf8'),
    ) as Coverage;
    for (const [path, entry] of Object.entries(file.items ?? {})) {
      const decisions = (['offered', 'omitted', 'planned'] as const).filter(
        (decision) => typeof entry[decision] === 'string' && entry[decision].trim() !== '',
      );
      assert.equal(decisions.length, 1, path);
      assert.match(entry.digest ?? '', /^[0-9a-f]{16}$/, path);
    }
  });
});
