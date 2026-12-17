/**
 * `underneath/dns`: name lookups in the shape of `node:dns`, through Tor,
 * with callbacks. `underneath/dns/promises` has the same with promises,
 * and is also this module's `promises`.
 *
 * A name the application knows, from its hosts file, is answered on this
 * machine; any other is looked up by a Tor exit relay. Tor looks up
 * addresses alone, so the queries for other records fail with `ENOTIMP`.
 *
 * Connecting by name is better than looking up a name and connecting to
 * the address: the exit relay then looks the name up itself, and no
 * address chosen on this machine is used.
 *
 * @packageDocumentation
 * @module underneath/dns
 */

import type * as nodeDns from 'node:dns';
import { promisify } from 'node:util';

import * as dnsPromises from './dns-promises.ts';
import type {
  AnyRecords,
  LookupAddress,
  LookupOptions,
  RecordType,
  RecordWithTtl,
  ResolveOptions,
  ResolverOptions,
} from './dns-promises.ts';
import { invalidArgType } from './errors.ts';
import type * as self from './dns.ts';

export type {
  AnyRecords,
  LookupAddress,
  LookupOptions,
  RecordType,
  RecordWithTtl,
  ResolveOptions,
  ResolverOptions,
};
export type {
  AnyAaaaRecord,
  AnyARecord,
  AnyCaaRecord,
  AnyCnameRecord,
  AnyMxRecord,
  AnyNaptrRecord,
  AnyNsRecord,
  AnyPtrRecord,
  AnyRecord,
  AnySoaRecord,
  AnySrvRecord,
  AnyTlsaRecord,
  AnyTxtRecord,
  CaaRecord,
  LookupAllOptions,
  LookupOneOptions,
  MxRecord,
  NaptrRecord,
  ResolveWithTtlOptions,
  SoaRecord,
  SrvRecord,
  TlsaRecord,
} from './dns-promises.ts';
export { getDefaultResultOrder, setDefaultResultOrder, type ResultOrder } from './dns-promises.ts';
export {
  ADDRGETNETWORKPARAMS,
  BADFAMILY,
  BADFLAGS,
  BADHINTS,
  BADNAME,
  BADQUERY,
  BADRESP,
  BADSTR,
  CANCELLED,
  CONNREFUSED,
  DESTRUCTION,
  EOF,
  FILE,
  FORMERR,
  LOADIPHLPAPI,
  NODATA,
  NOMEM,
  NONAME,
  NOTFOUND,
  NOTIMP,
  NOTINITIALIZED,
  REFUSED,
  SERVFAIL,
  TIMEOUT,
} from './dns-promises.ts';

// Node's flags of `lookup`'s `hints`, with the values of the system's
// `getaddrinfo`, as Node.js has them. The session's lookups take `hints`
// and ignore it. They are written out because the package never loads
// `node:dns`.
const linux = process.platform !== 'darwin' && process.platform !== 'win32';
/** Node's `dns.ADDRCONFIG`: the system's `AI_ADDRCONFIG`. */
export const ADDRCONFIG: number = linux ? 0x20 : 0x400;
/** Node's `dns.ALL`: the system's `AI_ALL`. */
export const ALL: number = linux ? 0x10 : 0x100;
/** Node's `dns.V4MAPPED`: the system's `AI_V4MAPPED`. */
export const V4MAPPED: number = linux ? 0x8 : 0x800;

/**
 * The same as `underneath/dns/promises`, as `dns.promises` is the same as
 * `node:dns/promises`.
 */
export const promises: dnsPromises.DnsPromisesModule = dnsPromises.default;

/** The callback of a lookup that returns one address. */
export type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string,
  family: number,
) => void;

/** The callback of a lookup that returns every address. */
export type LookupAllCallback = (
  error: NodeJS.ErrnoException | null,
  addresses: LookupAddress[],
) => void;

/**
 * A callback in the form of `node:dns`: an error with its `code`, or
 * `null` and what was found.
 */
export type ErrnoCallback<T> = (error: NodeJS.ErrnoException | null, value: T) => void;

function checkCallback(callback: unknown): asserts callback is (...args: never[]) => void {
  if (typeof callback !== 'function') {
    throw invalidArgType('callback', 'of type function', callback);
  }
}

/** Calls `callback` with what `work` resolves to, or with its error alone. */
//
// An argument that cannot be used throws from `work` at once, before any
// promise exists, as it does in `node:dns`.
function settle<T>(
  work: () => Promise<T>,
  callback: (error: NodeJS.ErrnoException | null, value?: T) => void,
): void {
  work().then(
    (value) => {
      callback(null, value);
    },
    (error: unknown) => {
      callback(error as Error);
    },
  );
}

/**
 * Looks up `hostname`'s addresses, as `dns.lookup` does, and calls
 * `callback` with the first, or with every one when `options.all` is set.
 */
export function lookup(hostname: string, callback: LookupCallback): void;
export function lookup(hostname: string, family: number, callback: LookupCallback): void;
export function lookup(
  hostname: string,
  options: LookupOptions & { all: true },
  callback: LookupAllCallback,
): void;
export function lookup(
  hostname: string,
  options: LookupOptions & { all?: false },
  callback: LookupCallback,
): void;
export function lookup(
  hostname: string,
  options: LookupOptions,
  callback: (
    error: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
): void;
export function lookup(
  hostname: string,
  options: LookupOptions | number | LookupCallback,
  callback?: LookupCallback | LookupAllCallback,
): void {
  const done = typeof options === 'function' ? options : callback;
  const given = typeof options === 'function' ? {} : options;
  checkCallback(done);
  const all = typeof given === 'object' && (given as LookupOptions | null)?.all === true;
  settle(
    () => dnsPromises.lookup(hostname, given),
    (error, found) => {
      // A failure is called back with the error alone, as in `node:dns`.
      if (error !== null) {
        (done as (error: Error) => void)(error);
      } else if (all) {
        (done as LookupAllCallback)(null, found as LookupAddress[]);
      } else {
        const { address, family } = found as LookupAddress;
        (done as LookupCallback)(null, address, family);
      }
    },
  );
}

// `util.promisify(lookup)` gives the promise form, with `address` and
// `family`, as it does for `node:dns`.
Object.defineProperty(lookup, promisify.custom, {
  value: dnsPromises.lookup,
  enumerable: false,
});

/** A resolver, as `dns.Resolver` is, with callbacks, bound to a session. */
export class Resolver {
  #inner: dnsPromises.Resolver;

  /** Creates a resolver that looks up through `options.session`. */
  constructor(options: ResolverOptions = {}) {
    this.#inner = new dnsPromises.Resolver(options);
  }

  /**
   * Fails every lookup in progress with `ECANCELLED` at once. This stops
   * the wait, not the lookup itself: a lookup already sent through Tor
   * runs to its end, and its answer is dropped.
   */
  cancel(): void {
    this.#inner.cancel();
  }

  /** Returns no servers: lookups go through Tor. */
  getServers(): string[] {
    return this.#inner.getServers();
  }

  /** Does nothing: lookups go through Tor. */
  setServers(servers: readonly string[]): void {
    this.#inner.setServers(servers);
  }

  /** Does nothing: no lookup is sent from an address of this machine. */
  setLocalAddress(ipv4?: string, ipv6?: string): void {
    this.#inner.setLocalAddress(ipv4, ipv6);
  }

  /** Calls `callback` with `hostname`'s IPv4 addresses, looked up through Tor. */
  resolve4(
    hostname: string,
    callback: (error: NodeJS.ErrnoException | null, addresses: string[]) => void,
  ): void;
  resolve4(
    hostname: string,
    options: ResolveOptions & { ttl: true },
    callback: (error: NodeJS.ErrnoException | null, addresses: RecordWithTtl[]) => void,
  ): void;
  resolve4(
    hostname: string,
    options: ResolveOptions & { ttl?: false },
    callback: (error: NodeJS.ErrnoException | null, addresses: string[]) => void,
  ): void;
  resolve4(
    hostname: string,
    options: ResolveOptions,
    callback: (error: NodeJS.ErrnoException | null, addresses: string[] | RecordWithTtl[]) => void,
  ): void;
  resolve4(hostname: string, ...rest: unknown[]): void {
    this.#addresses(4, hostname, rest);
  }

  /** Calls `callback` with `hostname`'s IPv6 addresses, looked up through Tor. */
  resolve6(
    hostname: string,
    callback: (error: NodeJS.ErrnoException | null, addresses: string[]) => void,
  ): void;
  resolve6(
    hostname: string,
    options: ResolveOptions & { ttl: true },
    callback: (error: NodeJS.ErrnoException | null, addresses: RecordWithTtl[]) => void,
  ): void;
  resolve6(
    hostname: string,
    options: ResolveOptions & { ttl?: false },
    callback: (error: NodeJS.ErrnoException | null, addresses: string[]) => void,
  ): void;
  resolve6(
    hostname: string,
    options: ResolveOptions,
    callback: (error: NodeJS.ErrnoException | null, addresses: string[] | RecordWithTtl[]) => void,
  ): void;
  resolve6(hostname: string, ...rest: unknown[]): void {
    this.#addresses(6, hostname, rest);
  }

  #addresses(family: 4 | 6, hostname: string, rest: unknown[]): void {
    const callback = rest.at(-1);
    checkCallback(callback);
    const options = (rest.length > 1 ? rest[0] : {}) as ResolveOptions;
    settle(
      () =>
        family === 4
          ? this.#inner.resolve4(hostname, options)
          : this.#inner.resolve6(hostname, options),
      callback as (error: NodeJS.ErrnoException | null, found?: unknown) => void,
    );
  }

  /**
   * Calls `callback` with `hostname`'s records of type `rrtype`: `A` and
   * `AAAA` through Tor; every other type fails with `ENOTIMP`.
   */
  resolve(hostname: string, callback: ErrnoCallback<string[]>): void;
  resolve(
    hostname: string,
    rrtype: 'A' | 'AAAA' | 'CNAME' | 'NS' | 'PTR',
    callback: ErrnoCallback<string[]>,
  ): void;
  resolve(hostname: string, rrtype: 'ANY', callback: ErrnoCallback<nodeDns.AnyRecord[]>): void;
  resolve(hostname: string, rrtype: 'CAA', callback: ErrnoCallback<nodeDns.CaaRecord[]>): void;
  resolve(hostname: string, rrtype: 'MX', callback: ErrnoCallback<nodeDns.MxRecord[]>): void;
  resolve(hostname: string, rrtype: 'NAPTR', callback: ErrnoCallback<nodeDns.NaptrRecord[]>): void;
  resolve(hostname: string, rrtype: 'SOA', callback: ErrnoCallback<nodeDns.SoaRecord>): void;
  resolve(hostname: string, rrtype: 'SRV', callback: ErrnoCallback<nodeDns.SrvRecord[]>): void;
  resolve(hostname: string, rrtype: 'TLSA', callback: ErrnoCallback<nodeDns.TlsaRecord[]>): void;
  resolve(hostname: string, rrtype: 'TXT', callback: ErrnoCallback<string[][]>): void;
  resolve(hostname: string, rrtype: RecordType, callback: ErrnoCallback<AnyRecords>): void;
  resolve(hostname: string, ...rest: unknown[]): void {
    const callback = rest.at(-1);
    checkCallback(callback);
    const rrtype = (rest.length > 1 ? rest[0] : 'A') as RecordType;
    settle(
      () => this.#inner.resolve(hostname, rrtype),
      callback as (error: NodeJS.ErrnoException | null) => void,
    );
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveAny(hostname: string, callback: ErrnoCallback<nodeDns.AnyRecord[]>): void {
    this.#unsupported(() => this.#inner.resolveAny(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveCaa(hostname: string, callback: ErrnoCallback<nodeDns.CaaRecord[]>): void {
    this.#unsupported(() => this.#inner.resolveCaa(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveCname(hostname: string, callback: ErrnoCallback<string[]>): void {
    this.#unsupported(() => this.#inner.resolveCname(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveMx(hostname: string, callback: ErrnoCallback<nodeDns.MxRecord[]>): void {
    this.#unsupported(() => this.#inner.resolveMx(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveNaptr(hostname: string, callback: ErrnoCallback<nodeDns.NaptrRecord[]>): void {
    this.#unsupported(() => this.#inner.resolveNaptr(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveNs(hostname: string, callback: ErrnoCallback<string[]>): void {
    this.#unsupported(() => this.#inner.resolveNs(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolvePtr(hostname: string, callback: ErrnoCallback<string[]>): void {
    this.#unsupported(() => this.#inner.resolvePtr(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveSoa(hostname: string, callback: ErrnoCallback<nodeDns.SoaRecord>): void {
    this.#unsupported(() => this.#inner.resolveSoa(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveSrv(hostname: string, callback: ErrnoCallback<nodeDns.SrvRecord[]>): void {
    this.#unsupported(() => this.#inner.resolveSrv(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveTlsa(hostname: string, callback: ErrnoCallback<nodeDns.TlsaRecord[]>): void {
    this.#unsupported(() => this.#inner.resolveTlsa(hostname), callback);
  }

  /** Calls `callback` with `ENOTIMP`: Tor looks up addresses alone. */
  resolveTxt(hostname: string, callback: ErrnoCallback<string[][]>): void {
    this.#unsupported(() => this.#inner.resolveTxt(hostname), callback);
  }

  /** Calls `callback` with the names of the address `ip`, as the promises' `Resolver.reverse` finds them. */
  reverse(
    ip: string,
    callback: (error: NodeJS.ErrnoException | null, hostnames: string[]) => void,
  ): void {
    checkCallback(callback);
    settle(
      () => this.#inner.reverse(ip),
      callback as (error: NodeJS.ErrnoException | null, names?: string[]) => void,
    );
  }

  // The callback is checked before the work starts, so a call without one
  // throws and leaves no failed promise behind.
  #unsupported(work: () => Promise<never>, callback: unknown): void {
    checkCallback(callback);
    work().catch((error: unknown) => {
      (callback as (error: Error) => void)(error as Error);
    });
  }
}

const resolver = new Resolver();

/** Returns no servers: lookups go through Tor. */
export const getServers: () => string[] = () => resolver.getServers();
/** Does nothing: lookups go through Tor. */
export const setServers: (servers: readonly string[]) => void = (servers) => {
  resolver.setServers(servers);
};
/** Calls back with `hostname`'s IPv4 addresses through the default session. */
export const resolve4: Resolver['resolve4'] = resolver.resolve4.bind(resolver);
/** Calls back with `hostname`'s IPv6 addresses through the default session. */
export const resolve6: Resolver['resolve6'] = resolver.resolve6.bind(resolver);
/** Calls back with `hostname`'s records of `rrtype` through the default session. */
export const resolve: Resolver['resolve'] = resolver.resolve.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveAny: Resolver['resolveAny'] = resolver.resolveAny.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveCaa: Resolver['resolveCaa'] = resolver.resolveCaa.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveCname: Resolver['resolveCname'] = resolver.resolveCname.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveMx: Resolver['resolveMx'] = resolver.resolveMx.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveNaptr: Resolver['resolveNaptr'] = resolver.resolveNaptr.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveNs: Resolver['resolveNs'] = resolver.resolveNs.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolvePtr: Resolver['resolvePtr'] = resolver.resolvePtr.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveSoa: Resolver['resolveSoa'] = resolver.resolveSoa.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveSrv: Resolver['resolveSrv'] = resolver.resolveSrv.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveTlsa: Resolver['resolveTlsa'] = resolver.resolveTlsa.bind(resolver);
/** Calls back with `ENOTIMP`. */
export const resolveTxt: Resolver['resolveTxt'] = resolver.resolveTxt.bind(resolver);
/** Calls back with the names of an address through the default session. */
export const reverse: Resolver['reverse'] = resolver.reverse.bind(resolver);

/** Calls back with `ENOTIMP`: Tor cannot look up the service of an address and port. */
export function lookupService(
  address: string,
  port: number,
  callback: (error: NodeJS.ErrnoException | null, hostname: string, service: string) => void,
): void {
  checkCallback(callback);
  dnsPromises.lookupService(address, port).catch((error: unknown) => {
    (callback as (error: Error) => void)(error as Error);
  });
}

/** The module's members, as its default export, in the way `node:dns` has one. */
export interface DnsModule {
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
  getDefaultResultOrder: typeof dnsPromises.getDefaultResultOrder;
  /** The same as {@link setDefaultResultOrder}. */
  setDefaultResultOrder: typeof dnsPromises.setDefaultResultOrder;
  /** The same as {@link promises}. */
  promises: typeof promises;
  /** The same as {@link ADDRCONFIG}. */
  ADDRCONFIG: typeof ADDRCONFIG;
  /** The same as {@link ALL}. */
  ALL: typeof ALL;
  /** The same as {@link V4MAPPED}. */
  V4MAPPED: typeof V4MAPPED;
  /** The same as `NODATA`. */
  NODATA: typeof dnsPromises.NODATA;
  /** The same as `FORMERR`. */
  FORMERR: typeof dnsPromises.FORMERR;
  /** The same as `SERVFAIL`. */
  SERVFAIL: typeof dnsPromises.SERVFAIL;
  /** The same as `NOTFOUND`. */
  NOTFOUND: typeof dnsPromises.NOTFOUND;
  /** The same as `NOTIMP`. */
  NOTIMP: typeof dnsPromises.NOTIMP;
  /** The same as `REFUSED`. */
  REFUSED: typeof dnsPromises.REFUSED;
  /** The same as `BADQUERY`. */
  BADQUERY: typeof dnsPromises.BADQUERY;
  /** The same as `BADNAME`. */
  BADNAME: typeof dnsPromises.BADNAME;
  /** The same as `BADFAMILY`. */
  BADFAMILY: typeof dnsPromises.BADFAMILY;
  /** The same as `BADRESP`. */
  BADRESP: typeof dnsPromises.BADRESP;
  /** The same as `CONNREFUSED`. */
  CONNREFUSED: typeof dnsPromises.CONNREFUSED;
  /** The same as `TIMEOUT`. */
  TIMEOUT: typeof dnsPromises.TIMEOUT;
  /** The same as `EOF`. */
  EOF: typeof dnsPromises.EOF;
  /** The same as `FILE`. */
  FILE: typeof dnsPromises.FILE;
  /** The same as `NOMEM`. */
  NOMEM: typeof dnsPromises.NOMEM;
  /** The same as `DESTRUCTION`. */
  DESTRUCTION: typeof dnsPromises.DESTRUCTION;
  /** The same as `BADSTR`. */
  BADSTR: typeof dnsPromises.BADSTR;
  /** The same as `BADFLAGS`. */
  BADFLAGS: typeof dnsPromises.BADFLAGS;
  /** The same as `NONAME`. */
  NONAME: typeof dnsPromises.NONAME;
  /** The same as `BADHINTS`. */
  BADHINTS: typeof dnsPromises.BADHINTS;
  /** The same as `NOTINITIALIZED`. */
  NOTINITIALIZED: typeof dnsPromises.NOTINITIALIZED;
  /** The same as `LOADIPHLPAPI`. */
  LOADIPHLPAPI: typeof dnsPromises.LOADIPHLPAPI;
  /** The same as `ADDRGETNETWORKPARAMS`. */
  ADDRGETNETWORKPARAMS: typeof dnsPromises.ADDRGETNETWORKPARAMS;
  /** The same as `CANCELLED`. */
  CANCELLED: typeof dnsPromises.CANCELLED;
}

/** The module, as `import dns from 'underneath/dns'` gives it. */
const dns: DnsModule = {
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
  getDefaultResultOrder: dnsPromises.getDefaultResultOrder,
  setDefaultResultOrder: dnsPromises.setDefaultResultOrder,
  promises,
  ADDRCONFIG,
  ALL,
  V4MAPPED,
  NODATA: dnsPromises.NODATA,
  FORMERR: dnsPromises.FORMERR,
  SERVFAIL: dnsPromises.SERVFAIL,
  NOTFOUND: dnsPromises.NOTFOUND,
  NOTIMP: dnsPromises.NOTIMP,
  REFUSED: dnsPromises.REFUSED,
  BADQUERY: dnsPromises.BADQUERY,
  BADNAME: dnsPromises.BADNAME,
  BADFAMILY: dnsPromises.BADFAMILY,
  BADRESP: dnsPromises.BADRESP,
  CONNREFUSED: dnsPromises.CONNREFUSED,
  TIMEOUT: dnsPromises.TIMEOUT,
  EOF: dnsPromises.EOF,
  FILE: dnsPromises.FILE,
  NOMEM: dnsPromises.NOMEM,
  DESTRUCTION: dnsPromises.DESTRUCTION,
  BADSTR: dnsPromises.BADSTR,
  BADFLAGS: dnsPromises.BADFLAGS,
  NONAME: dnsPromises.NONAME,
  BADHINTS: dnsPromises.BADHINTS,
  NOTINITIALIZED: dnsPromises.NOTINITIALIZED,
  LOADIPHLPAPI: dnsPromises.LOADIPHLPAPI,
  ADDRGETNETWORKPARAMS: dnsPromises.ADDRGETNETWORKPARAMS,
  CANCELLED: dnsPromises.CANCELLED,
};

// The default export is also a namespace of the module's types, as
// `node:dns`'s is, so `dns.AnyAaaaRecord` names a type after `import dns from`.
// The types are reached through `self`, since a name inside the namespace
// hides the module's own.
/* eslint-disable @typescript-eslint/no-namespace */
/** The module's types, under its default export, in the way `node:dns` has them. */
declare namespace dns {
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
  /** The same as {@link self.ErrnoCallback}. */
  export type ErrnoCallback<T> = self.ErrnoCallback<T>;
  /** The same as {@link self.LookupAddress}. */
  export type LookupAddress = self.LookupAddress;
  /** The same as {@link self.LookupAllCallback}. */
  export type LookupAllCallback = self.LookupAllCallback;
  /** The same as {@link self.LookupAllOptions}. */
  export type LookupAllOptions = self.LookupAllOptions;
  /** The same as {@link self.LookupCallback}. */
  export type LookupCallback = self.LookupCallback;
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

export default dns;
