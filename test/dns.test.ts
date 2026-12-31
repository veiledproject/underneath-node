import assert from 'node:assert/strict';
import * as nodeDns from 'node:dns';
import * as nodeDnsPromises from 'node:dns/promises';
import { after, before, describe, it } from 'node:test';
import { getSystemErrorMap } from 'node:util';

import dns, { lookup, promises, Resolver } from '../src/dns.ts';
import dnsPromises from '../src/dns-promises.ts';
import type { Session } from '../src/index.ts';
import { testSession } from './support.ts';

describe('underneath/dns', () => {
  let session: Session;

  before(() => {
    session = testSession();
  });

  after(async () => {
    await session.close();
  });

  it('looks up an address as given, with its family', async () => {
    assert.deepEqual(await promises.lookup('192.0.2.7', { session }), {
      address: '192.0.2.7',
      family: 4,
    });
    assert.deepEqual(await promises.lookup('2001:db8::7', { session }), {
      address: '2001:db8::7',
      family: 6,
    });
  });

  it('looks up a name from the hosts file without asking Tor', async () => {
    assert.deepEqual(await promises.lookup('four.test', { session }), {
      address: '10.10.10.10',
      family: 4,
    });
    assert.deepEqual(await promises.lookup('six.test', { session, all: true }), [
      { address: 'fd00::6', family: 6 },
    ]);
  });

  it('keeps to the family asked for, and orders as asked', async () => {
    assert.deepEqual(await promises.lookup('echo.test', { session, family: 6 }), {
      address: '::1',
      family: 6,
    });
    assert.deepEqual(await promises.lookup('echo.test', { session, family: 'IPv4' }), {
      address: '127.0.0.1',
      family: 4,
    });
    const v6first = await promises.lookup('echo.test', { session, all: true, order: 'ipv6first' });
    assert.equal(v6first[0]?.family, 6);
    const v4first = await promises.lookup('echo.test', { session, all: true, order: 'ipv4first' });
    assert.equal(v4first[0]?.family, 4);
  });

  it('fails with ENOTFOUND in Node’s form for a family the name lacks', async () => {
    await assert.rejects(promises.lookup('four.test', { session, family: 6 }), {
      code: 'ENOTFOUND',
      // getaddrinfo's EAI_NONAME, as Node's lookups give it.
      errno: [...getSystemErrorMap()].find(([, [name]]) => name === 'EAI_NONAME')?.[0],
      syscall: 'getaddrinfo',
      hostname: 'four.test',
      message: 'getaddrinfo ENOTFOUND four.test',
    });
    // The resolver's errors carry no errno, as Node's do not.
    const resolved = await new promises.Resolver({ session })
      .resolve6('four.test')
      .catch((error: unknown) => error as NodeJS.ErrnoException);
    assert.equal((resolved as NodeJS.ErrnoException).code, 'ENODATA');
    assert.equal((resolved as NodeJS.ErrnoException).errno, undefined);
  });

  it('calls back as dns.lookup does: one address, or all of them', async () => {
    const one = await new Promise<[Error | null, string, number]>((resolve) => {
      lookup('four.test', { session }, (error, address, family) => {
        resolve([error, address, family]);
      });
    });
    assert.deepEqual(one, [null, '10.10.10.10', 4]);
    const all = await new Promise<unknown>((resolve) => {
      lookup('six.test', { session, all: true }, (_error, addresses) => {
        resolve(addresses);
      });
    });
    assert.deepEqual(all, [{ address: 'fd00::6', family: 6 }]);
    const failed = await new Promise<unknown[]>((resolve) => {
      lookup('four.test', { session, family: 6 }, (...args: unknown[]) => {
        resolve(args);
      });
    });
    // A failure is called back with the error alone, as node:dns does.
    assert.equal(failed.length, 1);
    assert.equal((failed[0] as NodeJS.ErrnoException).code, 'ENOTFOUND');
    const failedAll = await new Promise<unknown[]>((resolve) => {
      lookup('four.test', { session, family: 6, all: true }, (...args: unknown[]) => {
        resolve(args);
      });
    });
    assert.equal(failedAll.length, 1);
    const failedResolve = await new Promise<unknown[]>((resolve) => {
      new Resolver({ session }).resolve6('four.test', (...args: unknown[]) => {
        resolve(args);
      });
    });
    assert.equal(failedResolve.length, 1);
    const failedReverse = await new Promise<unknown[]>((resolve) => {
      new Resolver({ session }).reverse('10.200.0.1', (...args: unknown[]) => {
        resolve(args);
      });
    });
    assert.equal(failedReverse.length, 1);
  });

  it('throws at once for arguments node:dns refuses', () => {
    assert.throws(
      () => {
        lookup(42 as unknown as string, () => undefined);
      },
      { code: 'ERR_INVALID_ARG_TYPE' },
    );
    assert.throws(
      () => {
        lookup('four.test', {}, undefined as unknown as () => void);
      },
      {
        code: 'ERR_INVALID_ARG_TYPE',
      },
    );
    assert.throws(
      () => {
        dnsPromises.setDefaultResultOrder('fastest' as 'verbatim');
      },
      {
        code: 'ERR_INVALID_ARG_VALUE',
      },
    );
    // Each query and reverse, in both forms, as node:dns checks them
    // before it looks anything up.
    const name = 42 as unknown as string;
    const callback = (): void => undefined;
    const resolver = new Resolver({ session });
    const promised = new promises.Resolver({ session });
    for (const call of [
      () => {
        resolver.resolve4(name, callback);
      },
      () => {
        resolver.resolve6(name, callback);
      },
      () => {
        resolver.resolve(name, 'A', callback);
      },
      () => {
        resolver.resolveMx(name, callback);
      },
      () => {
        resolver.reverse(name, callback);
      },
      () => {
        dns.lookupService(name, 80, callback);
      },
      () => promised.resolve4(name),
      () => promised.resolve6(name),
      () => promised.resolve(name),
      () => promised.resolveTxt(name),
      () => promised.reverse(name),
      () => promises.lookupService(name, 80),
    ]) {
      assert.throws(call, { code: 'ERR_INVALID_ARG_TYPE' });
    }
    assert.throws(
      () => {
        resolver.resolve('four.test', 'BOGUS' as 'A', callback);
      },
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
  });

  it('resolves A and AAAA records, with a time to live of 0 when asked', async () => {
    const resolver = new promises.Resolver({ session });
    assert.deepEqual(await resolver.resolve4('four.test'), ['10.10.10.10']);
    assert.deepEqual(await resolver.resolve6('six.test'), ['fd00::6']);
    assert.deepEqual(await resolver.resolve4('four.test', { ttl: true }), [
      { address: '10.10.10.10', ttl: 0 },
    ]);
    assert.deepEqual(await resolver.resolve('six.test', 'AAAA'), ['fd00::6']);
    await assert.rejects(resolver.resolve6('four.test'), { code: 'ENODATA', syscall: 'queryAaaa' });
  });

  it('refuses a session among the options of resolve4 and resolve6', () => {
    const refused = { code: 'ERR_INVALID_ARG_VALUE', message: /make a Resolver with the session/ };
    const options = { session } as object;
    const resolver = new promises.Resolver({ session });
    assert.throws(() => resolver.resolve4('four.test', options), refused);
    assert.throws(() => resolver.resolve6('six.test', options), refused);
    // The module's own functions, whose resolver has the default session.
    assert.throws(() => promises.resolve4('four.test', options), refused);
    assert.throws(() => {
      dns.resolve6('six.test', options, () => undefined);
    }, refused);
  });

  it('fails with ENOTIMP for every record Tor does not look up', async () => {
    const resolver = new promises.Resolver({ session });
    await assert.rejects(resolver.resolveMx('four.test'), { code: 'ENOTIMP', syscall: 'queryMx' });
    await assert.rejects(resolver.resolve('four.test', 'TXT'), {
      code: 'ENOTIMP',
      syscall: 'queryTxt',
    });
    assert.throws(() => resolver.resolve('four.test', 'BOGUS' as 'A'), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    const called = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      new Resolver({ session }).resolveTxt('four.test', resolve);
    });
    assert.equal(called?.code, 'ENOTIMP');
  });

  it('calls back with the addresses of a resolver bound to a session', async () => {
    const resolver = new Resolver({ session });
    const found = await new Promise<string[]>((resolve, reject) => {
      resolver.resolve4('four.test', (error, addresses) => {
        if (error === null) {
          resolve(addresses);
        } else {
          reject(error);
        }
      });
    });
    assert.deepEqual(found, ['10.10.10.10']);
    assert.deepEqual(resolver.getServers(), []);
    resolver.setServers(['8.8.8.8']);
    assert.deepEqual(resolver.getServers(), []);
  });

  it('answers an address with itself, whatever the family asked for, as node:dns does', async () => {
    assert.deepEqual(await promises.lookup('127.0.0.1', { family: 6, session } as never), {
      address: '127.0.0.1',
      family: 4,
    });
  });

  it('checks its options as node:dns does', async () => {
    await assert.rejects(promises.lookup('', { session } as never), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => promises.lookup('localhost', { all: 'yes' } as never), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    assert.throws(() => promises.lookup('localhost', { verbatim: 1 } as never), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    assert.throws(() => promises.lookup('localhost', { order: 'any' } as never), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.deepEqual(await promises.lookup('127.0.0.1', null as never), {
      address: '127.0.0.1',
      family: 4,
    });
  });

  it('promisifies lookup to an address and a family, as node:dns does', async () => {
    const { promisify } = await import('node:util');
    const found: unknown = await promisify(lookup)('127.0.0.1');
    assert.deepEqual(found, { address: '127.0.0.1', family: 4 });
  });

  it('throws for a missing callback and leaves no failed promise behind', async () => {
    const rejected: unknown[] = [];
    const listener = (reason: unknown): void => {
      rejected.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      for (const call of [
        () => {
          dns.resolveMx('example.com', undefined as never);
        },
        () => {
          new Resolver().resolveTxt('example.com', undefined as never);
        },
      ]) {
        assert.throws(call, { code: 'ERR_INVALID_ARG_TYPE' });
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off('unhandledRejection', listener);
    }
    assert.deepEqual(rejected, []);
  });

  it('has the default export and promises that node:dns has', () => {
    assert.equal(dns.lookup, lookup);
    assert.equal(dns.promises, dnsPromises);
    assert.equal(dns.Resolver, Resolver);
    assert.equal(dns.getDefaultResultOrder(), 'verbatim');
  });

  it('has the constants of node:dns and node:dns/promises, with their values', () => {
    for (const [name, value] of Object.entries(nodeDns)) {
      if (/^[A-Z][A-Z0-9_]*$/.test(name)) {
        assert.equal((dns as unknown as Record<string, unknown>)[name], value, name);
      }
    }
    for (const [name, value] of Object.entries(nodeDnsPromises)) {
      if (/^[A-Z][A-Z0-9_]*$/.test(name)) {
        assert.equal((dnsPromises as unknown as Record<string, unknown>)[name], value, name);
      }
    }
  });
});

describe('dns.reverse', () => {
  let session: Session;

  before(() => {
    session = testSession();
  });

  after(async () => {
    await session.close();
  });

  it('names a loopback address localhost, and an address the hosts file lists by its names', async () => {
    const resolver = new promises.Resolver({ session });
    assert.deepEqual(await resolver.reverse('127.0.0.1'), ['localhost']);
    assert.deepEqual(await resolver.reverse('10.10.10.10'), ['four.test']);
    assert.deepEqual(await resolver.reverse('::ffff:10.10.10.10'), ['four.test']);
  });

  it('fails with ENOTFOUND for an address of the network that nothing names, asking no one', async () => {
    const resolver = new promises.Resolver({ session });
    await assert.rejects(resolver.reverse('10.200.0.1'), {
      code: 'ENOTFOUND',
      syscall: 'getHostByAddr',
    });
    assert.equal(session.started, false);
  });

  it('refuses what is not an address, and calls back as dns.reverse does', async () => {
    await assert.rejects(new promises.Resolver({ session }).reverse('example.com'), {
      code: 'EINVAL',
    });
    const names = await new Promise<string[]>((resolve, reject) => {
      new Resolver({ session }).reverse('10.10.10.10', (error, found) => {
        if (error === null) {
          resolve(found);
        } else {
          reject(error);
        }
      });
    });
    assert.deepEqual(names, ['four.test']);
  });
});
