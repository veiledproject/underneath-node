/**
 * `underneath/dns/promises`: name lookups in the shape of
 * `node:dns/promises`, through Tor.
 *
 * A name the application knows, from its hosts file, is answered on this
 * machine; any other is looked up by a Tor exit relay. Tor looks up
 * addresses alone, so the queries for other records fail with `ENOTIMP`,
 * the code Node.js uses for a query a server does not implement.
 *
 * Connecting by name is better than looking up a name and connecting to
 * the address: the exit relay then looks the name up itself, and no
 * address chosen on this machine is used.
 *
 * @packageDocumentation
 * @module underneath/dns/promises
 */

import type * as nodeDns from 'node:dns';

import {
  codedError,
  fromNative,
  invalidArgType,
  invalidArgValue,
  type UnderneathError,
} from './errors.ts';
import { isIP } from './ip.ts';
import { defaultSession, nativeSession, type Session } from './session.ts';
import type * as self from './dns-promises.ts';

/** An address a lookup found. */
export interface LookupAddress {
  /** The address. */
  address: string;
  /** `4` or `6`. */
  family: number;
}

/** The order in which a lookup returns addresses. */
export type ResultOrder = 'verbatim' | 'ipv4first' | 'ipv6first';

/** Options of `lookup`. */
export interface LookupOptions {
  /** `4` or `'IPv4'`, `6` or `'IPv6'`, or `0` for either. Default: `0`. */
  family?: number | 'IPv4' | 'IPv6';
  /** Returns every address found, not only the first. Default: `false`. */
  all?: boolean;
  /** The order of the addresses. Default: `getDefaultResultOrder()`. */
  order?: ResultOrder;
  /** `true` for `'verbatim'`, `false` for `'ipv4first'`. Superseded by `order`. */
  verbatim?: boolean;
  /** Accepted and ignored: no system resolver is asked. */
  hints?: number;
  /** The session to look up through. Default: `defaultSession`. */
  session?: Session;
}

/** Options of `resolve4` and `resolve6`. */
export interface ResolveOptions {
  /**
   * Returns each address with a `ttl`. Tor does not pass the record's time
   * to live on, so it is always `0`: cache nothing.
   */
  ttl?: boolean;
}

/** An address with its time to live, which is always `0` through Tor. */
export interface RecordWithTtl {
  /** The address. */
  address: string;
  /** The time to live in seconds: always `0`, since Tor does not report it. */
  ttl: number;
}

/** Options of a `Resolver`. */
export interface ResolverOptions {
  /** The session the resolver looks up through. Default: `defaultSession`. */
  session?: Session;
  /** Accepted and ignored: the Tor client times its own lookups. */
  timeout?: number;
  /** Accepted and ignored: the Tor client retries its own lookups. */
  tries?: number;
}

/** Options of a lookup that returns one address, as `node:dns` names them. */
export interface LookupOneOptions extends LookupOptions {
  /** Returns the first address found. */
  all?: false;
}

/** Options of a lookup that returns every address, as `node:dns` names them. */
export interface LookupAllOptions extends LookupOptions {
  /** Returns every address found. */
  all: true;
}

/** Options of `resolve4` and `resolve6` that return times to live, as `node:dns` names them. */
export interface ResolveWithTtlOptions extends ResolveOptions {
  /** Returns each address with a `ttl`, which is always `0` through Tor. */
  ttl: true;
}

/** What `resolve` may find, by record type, as `node:dns` has it. */
export type AnyRecords =
  | string[]
  | nodeDns.AnyRecord[]
  | nodeDns.CaaRecord[]
  | nodeDns.MxRecord[]
  | nodeDns.NaptrRecord[]
  | nodeDns.SoaRecord
  | nodeDns.SrvRecord[]
  | nodeDns.TlsaRecord[]
  | string[][];

/** Node's own `dns.AnyAaaaRecord`. */
export type AnyAaaaRecord = nodeDns.AnyAaaaRecord;
/** Node's own `dns.AnyARecord`. */
export type AnyARecord = nodeDns.AnyARecord;
/** Node's own `dns.AnyCaaRecord`. */
export type AnyCaaRecord = nodeDns.AnyCaaRecord;
/** Node's own `dns.AnyCnameRecord`. */
export type AnyCnameRecord = nodeDns.AnyCnameRecord;
/** Node's own `dns.AnyMxRecord`. */
export type AnyMxRecord = nodeDns.AnyMxRecord;
/** Node's own `dns.AnyNaptrRecord`. */
export type AnyNaptrRecord = nodeDns.AnyNaptrRecord;
/** Node's own `dns.AnyNsRecord`. */
export type AnyNsRecord = nodeDns.AnyNsRecord;
/** Node's own `dns.AnyPtrRecord`. */
export type AnyPtrRecord = nodeDns.AnyPtrRecord;
/** Node's own `dns.AnyRecord`. */
export type AnyRecord = nodeDns.AnyRecord;
/** Node's own `dns.AnySoaRecord`. */
export type AnySoaRecord = nodeDns.AnySoaRecord;
/** Node's own `dns.AnySrvRecord`. */
export type AnySrvRecord = nodeDns.AnySrvRecord;
/** Node's own `dns.AnyTlsaRecord`. */
export type AnyTlsaRecord = nodeDns.AnyTlsaRecord;
/** Node's own `dns.AnyTxtRecord`. */
export type AnyTxtRecord = nodeDns.AnyTxtRecord;
/** Node's own `dns.CaaRecord`. */
export type CaaRecord = nodeDns.CaaRecord;
/** Node's own `dns.MxRecord`. */
export type MxRecord = nodeDns.MxRecord;
/** Node's own `dns.NaptrRecord`. */
export type NaptrRecord = nodeDns.NaptrRecord;
/** Node's own `dns.SoaRecord`. */
export type SoaRecord = nodeDns.SoaRecord;
/** Node's own `dns.SrvRecord`. */
export type SrvRecord = nodeDns.SrvRecord;
/** Node's own `dns.TlsaRecord`. */
export type TlsaRecord = nodeDns.TlsaRecord;

/** The record types `resolve` accepts, as `node:dns` names them. */
export type RecordType =
  | 'A'
  | 'AAAA'
  | 'ANY'
  | 'CAA'
  | 'CNAME'
  | 'MX'
  | 'NAPTR'
  | 'NS'
  | 'PTR'
  | 'SOA'
  | 'SRV'
  | 'TLSA'
  | 'TXT';

const RECORD_TYPES: readonly RecordType[] = [
  'A',
  'AAAA',
  'ANY',
  'CAA',
  'CNAME',
  'MX',
  'NAPTR',
  'NS',
  'PTR',
  'SOA',
  'SRV',
  'TLSA',
  'TXT',
];

let defaultOrder: ResultOrder = 'verbatim';

/** Returns the order `lookup` uses when a call gives none. */
export function getDefaultResultOrder(): ResultOrder {
  return defaultOrder;
}

/** Sets the order `lookup` uses when a call gives none, for this package alone. */
export function setDefaultResultOrder(order: ResultOrder): void {
  const given: unknown = order;
  if (given !== 'verbatim' && given !== 'ipv4first' && given !== 'ipv6first') {
    throw invalidArgValue(
      'dnsOrder',
      order,
      "must be one of: 'verbatim', 'ipv4first', 'ipv6first'",
    );
  }
  defaultOrder = order;
}

function checkHostname(hostname: unknown): asserts hostname is string {
  if (typeof hostname !== 'string') {
    throw invalidArgType('hostname', 'of type string', hostname);
  }
}

function familyOf(family: LookupOptions['family']): 0 | 4 | 6 {
  switch (family) {
    case undefined:
    case 0:
      return 0;
    case 4:
    case 'IPv4':
      return 4;
    case 6:
    case 'IPv6':
      return 6;
    default:
      throw invalidArgValue('family', family, 'must be one of: 0, 4, 6');
  }
}

/** Looks `hostname` up through `session`, giving each address its family. */
async function addressesOf(
  session: Session,
  hostname: string,
  syscall: string,
): Promise<LookupAddress[]> {
  let found: string[];
  try {
    found = await nativeSession(session).lookup(hostname);
  } catch (failure) {
    throw fromNative(failure, { syscall, hostname });
  }
  return found.map((address) => ({ address, family: isIP(address) }));
}

function noData(syscall: string, hostname: string): UnderneathError {
  return codedError('ENODATA', `${syscall} ENODATA ${hostname}`, { syscall, hostname });
}

function notFound(syscall: string, hostname: string): UnderneathError {
  return codedError('ENOTFOUND', `${syscall} ENOTFOUND ${hostname}`, { syscall, hostname });
}

function notImplemented(syscall: string, hostname: string): UnderneathError {
  return codedError('ENOTIMP', `${syscall} ENOTIMP ${hostname}`, { syscall, hostname });
}

/**
 * Looks up `hostname`'s addresses, as `dnsPromises.lookup` does: the first,
 * or every one with `all`.
 *
 * @throws `ENOTFOUND` if the name has no address of the family asked for.
 */
export function lookup(
  hostname: string,
  options: LookupOptions & { all: true },
): Promise<LookupAddress[]>;
export function lookup(
  hostname: string,
  options?: (LookupOptions & { all?: false }) | number,
): Promise<LookupAddress>;
export function lookup(
  hostname: string,
  options?: LookupOptions | number,
): Promise<LookupAddress | LookupAddress[]>;
export function lookup(
  hostname: string,
  options: LookupOptions | number = {},
): Promise<LookupAddress | LookupAddress[]> {
  // The arguments are checked before any promise exists, so one that cannot
  // be used throws at once, as it does in `node:dns`.
  checkHostname(hostname);
  // `null` is no options, as in `node:dns`.
  const passed: unknown = options;
  const given = (typeof passed === 'number' ? { family: passed } : (passed ?? {})) as LookupOptions;
  if (typeof given !== 'object') {
    throw invalidArgType('options', 'of type object', options);
  }
  const family = familyOf(given.family);
  for (const field of ['all', 'verbatim'] as const) {
    const value: unknown = given[field];
    if (value !== undefined && typeof value !== 'boolean') {
      throw invalidArgType(`options.${field}`, 'of type boolean', value);
    }
  }
  const order: unknown = given.order;
  if (
    order !== undefined &&
    order !== 'verbatim' &&
    order !== 'ipv4first' &&
    order !== 'ipv6first'
  ) {
    throw invalidArgValue(
      'options.order',
      order,
      "must be one of: 'verbatim', 'ipv4first', 'ipv6first'",
    );
  }
  if (hostname === '') {
    // As Node.js 26 does; earlier releases answered `null`.
    return Promise.reject(invalidArgValue('hostname', hostname, 'must be a valid hostname'));
  }
  const literal = isIP(hostname);
  if (literal !== 0) {
    // An address is its own answer, whatever the family asked for, as in
    // `node:dns`.
    const address = { address: hostname, family: literal };
    return Promise.resolve(given.all === true ? [address] : address);
  }
  return lookupChecked(hostname, given, family);
}

async function lookupChecked(
  hostname: string,
  given: LookupOptions,
  family: 0 | 4 | 6,
): Promise<LookupAddress | LookupAddress[]> {
  const order =
    given.order ??
    (given.verbatim === undefined ? defaultOrder : given.verbatim ? 'verbatim' : 'ipv4first');
  const found = (
    await addressesOf(given.session ?? defaultSession, hostname, 'getaddrinfo')
  ).filter((address) => family === 0 || address.family === family);
  if (order !== 'verbatim') {
    const first = order === 'ipv4first' ? 4 : 6;
    found.sort((a, b) => Number(b.family === first) - Number(a.family === first));
  }
  const [chosen] = found;
  if (chosen === undefined) {
    throw notFound('getaddrinfo', hostname);
  }
  return given.all === true ? found : chosen;
}

/**
 * Throws for a `session` among the options of a `resolve` function, which
 * would otherwise look the name up through the resolver's session without a
 * word, and so past the gate and the isolation of the one given.
 */
function refuseSession(options: object): void {
  const { session } = options as { session?: unknown };
  if (session !== undefined) {
    throw invalidArgValue(
      'options.session',
      session,
      'is not taken here: make a Resolver with the session',
    );
  }
}

/**
 * A resolver, as `dnsPromises.Resolver` is, bound to a session. Its
 * servers cannot be chosen: every lookup goes through Tor.
 */
export class Resolver {
  #session: Session | undefined;
  #pending = new Set<(error: Error) => void>();

  /** Creates a resolver that looks up through `options.session`. */
  constructor(options: ResolverOptions = {}) {
    this.#session = options.session;
  }

  /**
   * Rejects every lookup in progress with `ECANCELLED` at once. This stops
   * the wait, not the lookup itself: a lookup already sent through Tor
   * runs to its end, and its answer is dropped.
   */
  cancel(): void {
    for (const cancel of this.#pending) {
      cancel(codedError('ECANCELLED', 'The query was cancelled'));
    }
    this.#pending.clear();
  }

  /** Returns no servers: lookups go through Tor, not a server of the application's choice. */
  getServers(): string[] {
    return [];
  }

  /** Does nothing: lookups go through Tor, not a server of the application's choice. */
  setServers(_servers: readonly string[]): void {
    // Nothing to set; see the description.
  }

  /** Does nothing: no lookup is sent from an address of this machine. */
  setLocalAddress(_ipv4?: string, _ipv6?: string): void {
    // Nothing to set; see the description.
  }

  /** Runs `work`, unless `cancel()` fails it first. */
  async #run<T>(work: Promise<T>): Promise<T> {
    let cancel: ((error: Error) => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = reject;
    });
    if (cancel !== undefined) {
      this.#pending.add(cancel);
    }
    try {
      return await Promise.race([work, cancelled]);
    } finally {
      if (cancel !== undefined) {
        this.#pending.delete(cancel);
      }
    }
  }

  // The arguments are checked before any promise exists, so one that
  // cannot be used throws, as it does in `node:dns`.
  #addresses(hostname: string, family: 4 | 6, ttl: boolean): Promise<string[] | RecordWithTtl[]> {
    checkHostname(hostname);
    return this.#found(hostname, family, ttl);
  }

  async #found(hostname: string, family: 4 | 6, ttl: boolean): Promise<string[] | RecordWithTtl[]> {
    const syscall = family === 4 ? 'queryA' : 'queryAaaa';
    const found = (
      await this.#run(addressesOf(this.#session ?? defaultSession, hostname, syscall))
    ).filter((address) => address.family === family);
    if (found.length === 0) {
      throw noData(syscall, hostname);
    }
    return ttl
      ? found.map(({ address }) => ({ address, ttl: 0 }))
      : found.map(({ address }) => address);
  }

  /** Returns `hostname`'s IPv4 addresses, looked up through Tor. */
  resolve4(hostname: string, options: ResolveOptions & { ttl: true }): Promise<RecordWithTtl[]>;
  resolve4(hostname: string, options?: ResolveOptions & { ttl?: false }): Promise<string[]>;
  resolve4(hostname: string, options: ResolveOptions): Promise<string[] | RecordWithTtl[]>;
  resolve4(hostname: string, options: ResolveOptions = {}): Promise<string[] | RecordWithTtl[]> {
    refuseSession(options);
    return this.#addresses(hostname, 4, options.ttl === true);
  }

  /** Returns `hostname`'s IPv6 addresses, looked up through Tor. */
  resolve6(hostname: string, options: ResolveOptions & { ttl: true }): Promise<RecordWithTtl[]>;
  resolve6(hostname: string, options?: ResolveOptions & { ttl?: false }): Promise<string[]>;
  resolve6(hostname: string, options: ResolveOptions): Promise<string[] | RecordWithTtl[]>;
  resolve6(hostname: string, options: ResolveOptions = {}): Promise<string[] | RecordWithTtl[]> {
    refuseSession(options);
    return this.#addresses(hostname, 6, options.ttl === true);
  }

  /**
   * Returns `hostname`'s records of type `rrtype`. `A` and `AAAA` are looked
   * up through Tor; every other type fails with `ENOTIMP`.
   */
  resolve(hostname: string, rrtype?: 'A' | 'AAAA' | 'CNAME' | 'NS' | 'PTR'): Promise<string[]>;
  resolve(hostname: string, rrtype: 'ANY'): Promise<nodeDns.AnyRecord[]>;
  resolve(hostname: string, rrtype: 'CAA'): Promise<nodeDns.CaaRecord[]>;
  resolve(hostname: string, rrtype: 'MX'): Promise<nodeDns.MxRecord[]>;
  resolve(hostname: string, rrtype: 'NAPTR'): Promise<nodeDns.NaptrRecord[]>;
  resolve(hostname: string, rrtype: 'SOA'): Promise<nodeDns.SoaRecord>;
  resolve(hostname: string, rrtype: 'SRV'): Promise<nodeDns.SrvRecord[]>;
  resolve(hostname: string, rrtype: 'TLSA'): Promise<nodeDns.TlsaRecord[]>;
  resolve(hostname: string, rrtype: 'TXT'): Promise<string[][]>;
  resolve(hostname: string, rrtype: RecordType): Promise<AnyRecords>;
  resolve(hostname: string, rrtype: RecordType = 'A'): Promise<AnyRecords> {
    checkHostname(hostname);
    if (!RECORD_TYPES.includes(rrtype)) {
      throw invalidArgValue('rrtype', rrtype, 'is invalid');
    }
    if (rrtype === 'A') {
      return this.resolve4(hostname);
    }
    if (rrtype === 'AAAA') {
      return this.resolve6(hostname);
    }
    return this.#unsupported(`query${rrtype.charAt(0)}${rrtype.slice(1).toLowerCase()}`, hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveAny(hostname: string): Promise<never> {
    return this.#unsupported('queryAny', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveCaa(hostname: string): Promise<never> {
    return this.#unsupported('queryCaa', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveCname(hostname: string): Promise<never> {
    return this.#unsupported('queryCname', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveMx(hostname: string): Promise<never> {
    return this.#unsupported('queryMx', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveNaptr(hostname: string): Promise<never> {
    return this.#unsupported('queryNaptr', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveNs(hostname: string): Promise<never> {
    return this.#unsupported('queryNs', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolvePtr(hostname: string): Promise<never> {
    return this.#unsupported('queryPtr', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveSoa(hostname: string): Promise<never> {
    return this.#unsupported('querySoa', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveSrv(hostname: string): Promise<never> {
    return this.#unsupported('querySrv', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveTlsa(hostname: string): Promise<never> {
    return this.#unsupported('queryTlsa', hostname);
  }

  /** Fails with `ENOTIMP`: Tor looks up addresses alone. */
  resolveTxt(hostname: string): Promise<never> {
    return this.#unsupported('queryTxt', hostname);
  }

  /**
   * Returns the names of the address `ip`: `localhost` for a loopback
   * address, then the names the hosts file gives it, then those a Tor exit
   * relay finds (its PTR records). An address of this machine's network is
   * never sent to an exit relay, and fails with `ENOTFOUND` if the hosts
   * file does not name it.
   */
  reverse(ip: string): Promise<string[]> {
    if (typeof ip !== 'string') {
      throw invalidArgType('ip', 'of type string', ip);
    }
    return this.#reverse(ip);
  }

  async #reverse(ip: string): Promise<string[]> {
    if (isIP(ip) === 0) {
      throw codedError('EINVAL', `getHostByAddr EINVAL ${ip}`, {
        syscall: 'getHostByAddr',
        hostname: ip,
      });
    }
    try {
      return await this.#run(nativeSession(this.#session ?? defaultSession).lookupAddr(ip));
    } catch (failure) {
      throw fromNative(failure, { syscall: 'getHostByAddr', hostname: ip });
    }
  }

  #unsupported(syscall: string, hostname: string): Promise<never> {
    checkHostname(hostname);
    return Promise.reject(notImplemented(syscall, hostname));
  }
}

const resolver = new Resolver();

/** Returns no servers: lookups go through Tor. */
export const getServers: () => string[] = () => resolver.getServers();
/** Does nothing: lookups go through Tor. */
export const setServers: (servers: readonly string[]) => void = (servers) => {
  resolver.setServers(servers);
};
/** Returns `hostname`'s IPv4 addresses through the default session. */
export const resolve4: Resolver['resolve4'] = resolver.resolve4.bind(resolver);
/** Returns `hostname`'s IPv6 addresses through the default session. */
export const resolve6: Resolver['resolve6'] = resolver.resolve6.bind(resolver);
/** Returns `hostname`'s records of `rrtype` through the default session. */
export const resolve: Resolver['resolve'] = resolver.resolve.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveAny: Resolver['resolveAny'] = resolver.resolveAny.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveCaa: Resolver['resolveCaa'] = resolver.resolveCaa.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveCname: Resolver['resolveCname'] = resolver.resolveCname.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveMx: Resolver['resolveMx'] = resolver.resolveMx.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveNaptr: Resolver['resolveNaptr'] = resolver.resolveNaptr.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveNs: Resolver['resolveNs'] = resolver.resolveNs.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolvePtr: Resolver['resolvePtr'] = resolver.resolvePtr.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveSoa: Resolver['resolveSoa'] = resolver.resolveSoa.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveSrv: Resolver['resolveSrv'] = resolver.resolveSrv.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveTlsa: Resolver['resolveTlsa'] = resolver.resolveTlsa.bind(resolver);
/** Fails with `ENOTIMP`. */
export const resolveTxt: Resolver['resolveTxt'] = resolver.resolveTxt.bind(resolver);
/** Returns the names of an address through the default session. */
export const reverse: Resolver['reverse'] = resolver.reverse.bind(resolver);

/** Fails with `ENOTIMP`: Tor cannot look up the service of an address and port. */
export function lookupService(address: string, port: number): Promise<never> {
  if (typeof address !== 'string') {
    throw invalidArgType('address', 'of type string', address);
  }
  return Promise.reject(notImplemented('getnameinfo', `${address}:${String(port)}`));
}

// The codes of lookup errors, the same as Node's. A lookup here fails with
// `ENODATA`, `ENOTFOUND`, `ENOTIMP` or `ECANCELLED` among them. They are
// written out because the package never loads `node:dns`.
/** Node's `dnsPromises.NODATA`. */
export const NODATA = 'ENODATA';
/** Node's `dnsPromises.FORMERR`. */
export const FORMERR = 'EFORMERR';
/** Node's `dnsPromises.SERVFAIL`. */
export const SERVFAIL = 'ESERVFAIL';
/** Node's `dnsPromises.NOTFOUND`. */
export const NOTFOUND = 'ENOTFOUND';
/** Node's `dnsPromises.NOTIMP`. */
export const NOTIMP = 'ENOTIMP';
/** Node's `dnsPromises.REFUSED`. */
export const REFUSED = 'EREFUSED';
/** Node's `dnsPromises.BADQUERY`. */
export const BADQUERY = 'EBADQUERY';
/** Node's `dnsPromises.BADNAME`. */
export const BADNAME = 'EBADNAME';
/** Node's `dnsPromises.BADFAMILY`. */
export const BADFAMILY = 'EBADFAMILY';
/** Node's `dnsPromises.BADRESP`. */
export const BADRESP = 'EBADRESP';
/** Node's `dnsPromises.CONNREFUSED`. */
export const CONNREFUSED = 'ECONNREFUSED';
/** Node's `dnsPromises.TIMEOUT`. */
export const TIMEOUT = 'ETIMEOUT';
/** Node's `dnsPromises.EOF`. */
export const EOF = 'EOF';
/** Node's `dnsPromises.FILE`. */
export const FILE = 'EFILE';
/** Node's `dnsPromises.NOMEM`. */
export const NOMEM = 'ENOMEM';
/** Node's `dnsPromises.DESTRUCTION`. */
export const DESTRUCTION = 'EDESTRUCTION';
/** Node's `dnsPromises.BADSTR`. */
export const BADSTR = 'EBADSTR';
/** Node's `dnsPromises.BADFLAGS`. */
export const BADFLAGS = 'EBADFLAGS';
/** Node's `dnsPromises.NONAME`. */
export const NONAME = 'ENONAME';
/** Node's `dnsPromises.BADHINTS`. */
export const BADHINTS = 'EBADHINTS';
/** Node's `dnsPromises.NOTINITIALIZED`. */
export const NOTINITIALIZED = 'ENOTINITIALIZED';
/** Node's `dnsPromises.LOADIPHLPAPI`. */
export const LOADIPHLPAPI = 'ELOADIPHLPAPI';
/** Node's `dnsPromises.ADDRGETNETWORKPARAMS`. */
export const ADDRGETNETWORKPARAMS = 'EADDRGETNETWORKPARAMS';
/** Node's `dnsPromises.CANCELLED`. */
export const CANCELLED = 'ECANCELLED';

/** The module's members, as its default export, in the way `node:dns/promises` has one. */
export interface DnsPromisesModule {
  /** The same as {@link lookup}. */
  lookup: typeof lookup;
  /** The same as {@link lookupService}. */
  lookupService: typeof lookupService;
  /** The same as {@link Resolver}. */
  Resolver: typeof Resolver;
  /** The same as {@link resolve}. */
  resolve: typeof resolve;
  /** The same as {@link resolve4}. */
  resolve4: typeof resolve4;
  /** The same as {@link resolve6}. */
  resolve6: typeof resolve6;
  /** The same as {@link resolveAny}. */
  resolveAny: typeof resolveAny;
  /** The same as {@link resolveCaa}. */
  resolveCaa: typeof resolveCaa;
  /** The same as {@link resolveCname}. */
  resolveCname: typeof resolveCname;
  /** The same as {@link resolveMx}. */
  resolveMx: typeof resolveMx;
  /** The same as {@link resolveNaptr}. */
  resolveNaptr: typeof resolveNaptr;
  /** The same as {@link resolveNs}. */
  resolveNs: typeof resolveNs;
  /** The same as {@link resolvePtr}. */
  resolvePtr: typeof resolvePtr;
  /** The same as {@link resolveSoa}. */
  resolveSoa: typeof resolveSoa;
  /** The same as {@link resolveSrv}. */
  resolveSrv: typeof resolveSrv;
  /** The same as {@link resolveTlsa}. */
  resolveTlsa: typeof resolveTlsa;
  /** The same as {@link resolveTxt}. */
  resolveTxt: typeof resolveTxt;
  /** The same as {@link reverse}. */
  reverse: typeof reverse;
  /** The same as {@link getServers}. */
  getServers: typeof getServers;
  /** The same as {@link setServers}. */
  setServers: typeof setServers;
  /** The same as {@link getDefaultResultOrder}. */
  getDefaultResultOrder: typeof getDefaultResultOrder;
  /** The same as {@link setDefaultResultOrder}. */
  setDefaultResultOrder: typeof setDefaultResultOrder;
  /** The same as `dnsPromises.NODATA`. */
  NODATA: typeof NODATA;
  /** The same as `dnsPromises.FORMERR`. */
  FORMERR: typeof FORMERR;
  /** The same as `dnsPromises.SERVFAIL`. */
  SERVFAIL: typeof SERVFAIL;
  /** The same as `dnsPromises.NOTFOUND`. */
  NOTFOUND: typeof NOTFOUND;
  /** The same as `dnsPromises.NOTIMP`. */
  NOTIMP: typeof NOTIMP;
  /** The same as `dnsPromises.REFUSED`. */
  REFUSED: typeof REFUSED;
  /** The same as `dnsPromises.BADQUERY`. */
  BADQUERY: typeof BADQUERY;
  /** The same as `dnsPromises.BADNAME`. */
  BADNAME: typeof BADNAME;
  /** The same as `dnsPromises.BADFAMILY`. */
  BADFAMILY: typeof BADFAMILY;
  /** The same as `dnsPromises.BADRESP`. */
  BADRESP: typeof BADRESP;
  /** The same as `dnsPromises.CONNREFUSED`. */
  CONNREFUSED: typeof CONNREFUSED;
  /** The same as `dnsPromises.TIMEOUT`. */
  TIMEOUT: typeof TIMEOUT;
  /** The same as `dnsPromises.EOF`. */
  EOF: typeof EOF;
  /** The same as `dnsPromises.FILE`. */
  FILE: typeof FILE;
  /** The same as `dnsPromises.NOMEM`. */
  NOMEM: typeof NOMEM;
  /** The same as `dnsPromises.DESTRUCTION`. */
  DESTRUCTION: typeof DESTRUCTION;
  /** The same as `dnsPromises.BADSTR`. */
  BADSTR: typeof BADSTR;
  /** The same as `dnsPromises.BADFLAGS`. */
  BADFLAGS: typeof BADFLAGS;
  /** The same as `dnsPromises.NONAME`. */
  NONAME: typeof NONAME;
  /** The same as `dnsPromises.BADHINTS`. */
  BADHINTS: typeof BADHINTS;
  /** The same as `dnsPromises.NOTINITIALIZED`. */
  NOTINITIALIZED: typeof NOTINITIALIZED;
  /** The same as `dnsPromises.LOADIPHLPAPI`. */
  LOADIPHLPAPI: typeof LOADIPHLPAPI;
  /** The same as `dnsPromises.ADDRGETNETWORKPARAMS`. */
  ADDRGETNETWORKPARAMS: typeof ADDRGETNETWORKPARAMS;
  /** The same as `dnsPromises.CANCELLED`. */
  CANCELLED: typeof CANCELLED;
}

/** The module, as `import dnsPromises from 'underneath/dns/promises'` gives it. */
const dnsPromises: DnsPromisesModule = {
  lookup,
  lookupService,
  Resolver,
  resolve,
  resolve4,
  resolve6,
  resolveAny,
  resolveCaa,
  resolveCname,
  resolveMx,
  resolveNaptr,
  resolveNs,
  resolvePtr,
  resolveSoa,
  resolveSrv,
  resolveTlsa,
  resolveTxt,
  reverse,
  getServers,
  setServers,
  getDefaultResultOrder,
  setDefaultResultOrder,
  NODATA,
  FORMERR,
  SERVFAIL,
  NOTFOUND,
  NOTIMP,
  REFUSED,
  BADQUERY,
  BADNAME,
  BADFAMILY,
  BADRESP,
  CONNREFUSED,
  TIMEOUT,
  EOF,
  FILE,
  NOMEM,
  DESTRUCTION,
  BADSTR,
  BADFLAGS,
  NONAME,
  BADHINTS,
  NOTINITIALIZED,
  LOADIPHLPAPI,
  ADDRGETNETWORKPARAMS,
  CANCELLED,
};

// The default export is also a namespace of the module's types, as
// `node:dns/promises`'s is, so `dnsPromises.AnyAaaaRecord` names a type after `import dnsPromises from`.
// The types are reached through `self`, since a name inside the namespace
// hides the module's own.
/* eslint-disable @typescript-eslint/no-namespace */
/** The module's types, under its default export, in the way `node:dns/promises` has them. */
declare namespace dnsPromises {
  /** The same as {@link self.AnyAaaaRecord}. */
  export type AnyAaaaRecord = self.AnyAaaaRecord;
  /** The same as {@link self.AnyARecord}. */
  export type AnyARecord = self.AnyARecord;
  /** The same as {@link self.AnyCaaRecord}. */
  export type AnyCaaRecord = self.AnyCaaRecord;
  /** The same as {@link self.AnyCnameRecord}. */
  export type AnyCnameRecord = self.AnyCnameRecord;
  /** The same as {@link self.AnyMxRecord}. */
  export type AnyMxRecord = self.AnyMxRecord;
  /** The same as {@link self.AnyNaptrRecord}. */
  export type AnyNaptrRecord = self.AnyNaptrRecord;
  /** The same as {@link self.AnyNsRecord}. */
  export type AnyNsRecord = self.AnyNsRecord;
  /** The same as {@link self.AnyPtrRecord}. */
  export type AnyPtrRecord = self.AnyPtrRecord;
  /** The same as {@link self.AnyRecord}. */
  export type AnyRecord = self.AnyRecord;
  /** The same as {@link self.AnyRecords}. */
  export type AnyRecords = self.AnyRecords;
  /** The same as {@link self.AnySoaRecord}. */
  export type AnySoaRecord = self.AnySoaRecord;
  /** The same as {@link self.AnySrvRecord}. */
  export type AnySrvRecord = self.AnySrvRecord;
  /** The same as {@link self.AnyTlsaRecord}. */
  export type AnyTlsaRecord = self.AnyTlsaRecord;
  /** The same as {@link self.AnyTxtRecord}. */
  export type AnyTxtRecord = self.AnyTxtRecord;
  /** The same as {@link self.CaaRecord}. */
  export type CaaRecord = self.CaaRecord;
  /** The same as {@link self.LookupAddress}. */
  export type LookupAddress = self.LookupAddress;
  /** The same as {@link self.LookupAllOptions}. */
  export type LookupAllOptions = self.LookupAllOptions;
  /** The same as {@link self.LookupOneOptions}. */
  export type LookupOneOptions = self.LookupOneOptions;
  /** The same as {@link self.LookupOptions}. */
  export type LookupOptions = self.LookupOptions;
  /** The same as {@link self.MxRecord}. */
  export type MxRecord = self.MxRecord;
  /** The same as {@link self.NaptrRecord}. */
  export type NaptrRecord = self.NaptrRecord;
  /** The same as {@link self.RecordType}. */
  export type RecordType = self.RecordType;
  /** The same as {@link self.RecordWithTtl}. */
  export type RecordWithTtl = self.RecordWithTtl;
  /** The same as {@link self.ResolveOptions}. */
  export type ResolveOptions = self.ResolveOptions;
  /** The same as {@link self.Resolver}. */
  export type Resolver = self.Resolver;
  /** The same as {@link self.ResolverOptions}. */
  export type ResolverOptions = self.ResolverOptions;
  /** The same as {@link self.ResolveWithTtlOptions}. */
  export type ResolveWithTtlOptions = self.ResolveWithTtlOptions;
  /** The same as {@link self.ResultOrder}. */
  export type ResultOrder = self.ResultOrder;
  /** The same as {@link self.SoaRecord}. */
  export type SoaRecord = self.SoaRecord;
  /** The same as {@link self.SrvRecord}. */
  export type SrvRecord = self.SrvRecord;
  /** The same as {@link self.TlsaRecord}. */
  export type TlsaRecord = self.TlsaRecord;
}
/* eslint-enable @typescript-eslint/no-namespace */

export default dnsPromises;
