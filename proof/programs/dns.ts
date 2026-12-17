// underneath/dns: a lookup, a name that does not exist, and a reverse
// lookup, each through Tor, asking no resolver of this machine.

import { promisify } from 'node:util';

import { Session } from 'underneath';
import dns, { type LookupAddress } from 'underneath/dns';

import { passed, retried, within } from './support.ts';

const session = new Session({ name: 'proof', persist: false });
const lookupAll = promisify(
  (hostname: string, callback: (error: Error | null, addresses: LookupAddress[]) => void): void => {
    dns.lookup(hostname, { all: true, session }, callback);
  },
);
const found = await retried(session, 'dns.lookup', () => lookupAll('example.com'));
if (found.length === 0 || found.some(({ address }) => address.startsWith('127.'))) {
  throw new Error(`dns.lookup found ${JSON.stringify(found)}`);
}
const missing = await within(
  120_000,
  'dns.lookup of a name that does not exist',
  lookupAll('name-that-does-not-exist.example.com').then(
    () => undefined,
    (error: unknown) => error,
  ),
);
if ((missing as NodeJS.ErrnoException | undefined)?.code !== 'ENOTFOUND') {
  throw new Error(`a name that does not exist was found, or failed otherwise: ${String(missing)}`);
}
const resolver = new dns.Resolver({ session });
const reverse = promisify(resolver.reverse.bind(resolver));
const names = await retried(session, 'dns.reverse', () => reverse('1.1.1.1'));
if (!names.includes('one.one.one.one')) {
  throw new Error(`dns.reverse found ${JSON.stringify(names)}`);
}
await session.close();
passed('dns');
