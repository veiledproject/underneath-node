/**
 * How a session reaches the Tor network: the ways it may try, the bridges it
 * goes through, and who looks up the names that this takes.
 *
 * @packageDocumentation
 */

import { randomUUID } from 'node:crypto';

import {
  binding,
  type NativeBridgeRequest,
  type NativeLookup,
  type NativeReach,
} from './binding.ts';
import { fromNative, invalidArgType, invalidArgValue } from './errors.ts';
import { isIP } from './ip.ts';

/**
 * A way to the Tor network.
 *
 * - `relays`: the relays the network lists publicly, without a bridge.
 * - `bridges`: the bridges the application gave.
 * - `kept`: bridges the Tor Project gave earlier.
 * - `fetched`: bridges the Tor Project was asked for in this start.
 */
export type Way = 'relays' | 'bridges' | 'kept' | 'fetched';

/** Where a bridge that does not work failed, in the order the stages come. */
export type BridgeStage = 'connection' | 'transport' | 'handshake' | 'identity' | 'other';

/** Why the Tor Project gave no bridges. */
export type NoBridgesReason =
  'unreachable' | 'refused' | 'noneForCountry' | 'countryUnknown' | 'tooOften' | 'other';

/** An IP address and a port. */
export interface BridgeAddress {
  /** The IPv4 or IPv6 address. */
  address: string;
  /** The port. */
  port: number;
}

/** What to ask the Tor Project for, and how. Every option has a default. */
export interface BridgeRequest {
  /**
   * The country the bridges have to work in, as a code of two letters such
   * as `'de'`. Default: the one the request comes from.
   */
  country?: string;
  /**
   * Asks for what the service gives where it has no advice for the country,
   * or does not know which one it is. Default: `false`.
   */
  defaults?: boolean;
  /**
   * The address of the service, which is then not looked up. Default: its
   * name is looked up as the session's `bridgeLookup` says.
   */
  address?: BridgeAddress;
  /**
   * The lines of meek bridges that lead to the service, tried in order. The
   * service is asked openly only if none works. Default: none.
   */
  through?: readonly string[];
  /**
   * `false` never asks openly, which shows whoever watches the network that
   * the user looks for a bridge, but only by `through`. Default: `true`.
   */
  direct?: boolean;
}

/** Goes by the bridges given, and by nothing else. */
export interface BridgesReach {
  /** Goes by `bridges` alone. */
  mode: 'bridges';
  /** The bridge lines, as Tor gives them out: at least one, at most 256. */
  bridges: readonly string[];
}

/** Tries one way after another until one works. */
export interface AutomaticReach {
  /** Tries the ways in turn, and begins the next run with the one that worked. */
  mode: 'automatic';
  /** Bridge lines to try before anything else. Default: none. */
  prefer?: readonly string[];
  /**
   * `false` connects to no relay the network lists, only to bridges. It may
   * still ask for bridges openly. Default: `true`.
   */
  relays?: boolean;
  /**
   * `false` connects to no relay the network lists, as `relays: false`, and
   * never asks for bridges openly, which holds for `session.fetchBridges()`
   * too. A bridge in `prefer` that has no transport is still used, and a
   * connection to it can be recognized as Tor's. Default: `true`.
   */
  direct?: boolean;
  /**
   * Whether the session asks the Tor Project for bridges by itself once
   * nothing else works, or how it asks. `false` also uses none it gave before. `session.fetchBridges()` goes by its
   * own options. Default: `true`.
   */
  fetchBridges?: boolean | BridgeRequest;
}

/**
 * How a session may reach the Tor network.
 *
 * - `'direct'`: by the relays the network lists.
 * - `'automatic'`: by whatever works, as `{ mode: 'automatic' }`.
 * - An object for the bridges given, or for an automatic session with
 *   options.
 */
export type Reach = 'direct' | 'automatic' | BridgesReach | AutomaticReach;

/**
 * A lookup of the application's own for the names that reaching Tor takes:
 * the servers a bridge's line names, and the service that gives bridges. No
 * name the application connects to or looks up comes here.
 *
 * It is given the name, and returns its IP addresses in the order to try
 * them. It has eight seconds: then, or once the answer is not needed,
 * `signal` aborts. One that throws, rejects or returns anything else fails
 * that lookup alone.
 */
export type BridgeLookup = (
  name: string,
  options: { signal: AbortSignal },
) => readonly string[] | Promise<readonly string[]>;

const REQUEST = ['country', 'defaults', 'address', 'through', 'direct'];
const MODES: Readonly<Record<string, readonly string[]>> = {
  bridges: ['mode', 'bridges'],
  automatic: ['mode', 'prefer', 'relays', 'direct', 'fetchBridges'],
};

/**
 * Throws unless `given` holds only `allowed` options. An option that is
 * misspelt or of another mode must not pass unseen: the user would be seen
 * reaching for Tor in a way the application meant to rule out.
 */
function only(given: object, allowed: readonly string[], name: string): void {
  // Those it inherits are read too, so they are checked too.
  for (const option in given) {
    if (!allowed.includes(option)) {
      throw invalidArgValue(`${name}.${option}`, given, 'is not an option here');
    }
  }
}

function boolean(value: unknown, name: string): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw invalidArgType(name, 'of type boolean', value);
  }
}

/** Whether `value` is an array of strings alone, without a hole, which `every()` would pass over. */
export function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && Array.from(value).every((item) => typeof item === 'string');
}

/** Throws Node's error unless `lines` is an array of strings, without showing it: bridge lines are secrets. */
export function checkLines(lines: unknown, name: string): asserts lines is readonly string[] {
  if (!isStrings(lines)) {
    throw invalidArgType(name, 'an array of strings', lines, true);
  }
}

/** Returns `address` as the addon takes it, `address:port`, or throws Node's error. */
function endpointOf(address: unknown, name: string): string {
  if (typeof address !== 'object' || address === null) {
    throw invalidArgType(name, 'of type object', address);
  }
  const { address: ip, port } = address as Record<string, unknown>;
  const family = typeof ip === 'string' && !ip.includes('%') ? isIP(ip) : 0;
  if (family === 0) {
    throw invalidArgValue(`${name}.address`, ip, 'must be an IP address');
  }
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
    throw invalidArgValue(`${name}.port`, port, 'must be a port');
  }
  return family === 6 ? `[${ip as string}]:${String(port)}` : `${ip as string}:${String(port)}`;
}

/**
 * Returns the addon's form of a request for bridges, or throws Node's error
 * for one that cannot be used.
 *
 * @internal
 */
export function requestOf(
  request: unknown,
  name: string,
  more: readonly string[] = [],
): NativeBridgeRequest {
  if (typeof request !== 'object' || request === null) {
    throw invalidArgType(name, 'of type object', request);
  }
  only(request, [...REQUEST, ...more], name);
  const { country, defaults, address, through, direct } = request as Record<string, unknown>;
  if (country !== undefined && (typeof country !== 'string' || !/^[A-Za-z]{2}$/.test(country))) {
    throw invalidArgValue(`${name}.country`, country, 'must be a code of two letters');
  }
  boolean(defaults, `${name}.defaults`);
  boolean(direct, `${name}.direct`);
  if (through !== undefined) {
    checkLines(through, `${name}.through`);
  }
  return {
    ...(country === undefined ? {} : { country }),
    defaults: defaults === true,
    ...(address === undefined ? {} : { address: endpointOf(address, `${name}.address`) }),
    through: [...(through ?? [])],
    direct: direct !== false,
  };
}

/**
 * Returns the addon's form of `reach`, or throws Node's error for one that
 * cannot be used.
 *
 * @internal
 */
export function reachOf(reach: unknown, name: string): NativeReach {
  const plain = { bridges: [], relays: true, direct: true, fetch: true };
  if (reach === 'direct' || reach === 'automatic') {
    return { mode: reach, ...plain };
  }
  if (typeof reach !== 'object' || reach === null) {
    throw invalidArgValue(name, reach, "must be 'direct', 'automatic' or an object", true);
  }
  const given = reach as Record<string, unknown>;
  const { mode } = given;
  const allowed = typeof mode === 'string' && Object.hasOwn(MODES, mode) ? MODES[mode] : undefined;
  if (allowed === undefined) {
    throw invalidArgValue(`${name}.mode`, mode, "must be 'bridges' or 'automatic'");
  }
  only(given, allowed, name);
  if (mode === 'bridges') {
    checkLines(given['bridges'], `${name}.bridges`);
    if (given['bridges'].length === 0) {
      throw invalidArgValue(`${name}.bridges`, given['bridges'], 'must hold a bridge');
    }
    return { mode, ...plain, bridges: [...given['bridges']] };
  }
  const { prefer, relays, direct, fetchBridges } = given;
  if (prefer !== undefined) {
    checkLines(prefer, `${name}.prefer`);
  }
  boolean(relays, `${name}.relays`);
  boolean(direct, `${name}.direct`);
  if (relays === true && direct === false) {
    throw invalidArgValue(`${name}.relays`, relays, `cannot be true while ${name}.direct is false`);
  }
  return {
    mode: 'automatic',
    bridges: [...(prefer ?? [])],
    relays: relays !== false,
    direct: direct !== false,
    fetch: fetchBridges !== false,
    ...(fetchBridges === undefined || typeof fetchBridges === 'boolean'
      ? {}
      : { request: requestOf(fetchBridges, `${name}.fetchBridges`) }),
  };
}

/** Throws Node's error unless `lookup` can be a session's `bridgeLookup`. */
export function checkLookup(
  lookup: unknown,
  name: string,
): asserts lookup is boolean | BridgeLookup | undefined {
  if (lookup !== undefined && typeof lookup !== 'boolean' && typeof lookup !== 'function') {
    throw invalidArgType(name, 'of type boolean or function', lookup);
  }
}

// What tells one lookup function from another where the options of two
// sessions of a name are compared, in whatever thread they are: a function
// has no other name of its own.
const names = new WeakMap<BridgeLookup, string>();

/**
 * Returns a name of `lookup` that no other function in the process has.
 *
 * @internal
 */
export function lookupName(lookup: BridgeLookup): string {
  let name = names.get(lookup);
  if (name === undefined) {
    name = randomUUID();
    names.set(lookup, name);
  }
  return name;
}

/**
 * Returns what the addon calls with each question for `lookup`, and with its
 * number alone once the answer is not waited for. It never throws and leaves
 * no rejection unhandled.
 *
 * @internal
 */
export function lookupSink(lookup: BridgeLookup): (question: NativeLookup) => void {
  const asked = new Map<number, AbortController>();
  return ({ id, name }) => {
    if (name === undefined) {
      const controller = asked.get(id);
      asked.delete(id);
      controller?.abort();
      return;
    }
    const controller = new AbortController();
    asked.set(id, controller);
    void (async () => {
      let addresses: string[] = [];
      let failure: string | undefined;
      try {
        const answer: unknown = await lookup(name, { signal: controller.signal });
        if (isStrings(answer) && answer.every((address) => isIP(address) !== 0)) {
          addresses = [...answer];
        } else {
          failure = 'bridgeLookup returned what is no array of IP addresses';
        }
      } catch (error) {
        // Whatever was thrown, the addon gets text.
        const message: unknown = error instanceof Error ? error.message : undefined;
        failure = typeof message === 'string' ? message : 'bridgeLookup failed';
      }
      asked.delete(id);
      binding().answerLookup(id, addresses, failure);
    })();
  };
}

/**
 * Returns the bridge line `line` with `address` in place of its own.
 *
 * The line of a webtunnel or meek bridge often holds the name of a server
 * and a placeholder for its address, so the name has to be looked up outside
 * Tor. With the server's address in the line, nothing is looked up. The port
 * is that of the line's `url`: 443 if it has none. For a dnstt bridge, give
 * the address and port of the line's first resolver, and for a snowflake
 * bridge those of the website that leads to its broker. Any further resolver,
 * and the STUN servers, are written into the line as addresses instead. Any
 * further website is still looked up: keep one in `fronts`.
 *
 * @example
 * ```ts
 * import { bridgeAt } from 'underneath';
 *
 * const line =
 *   'webtunnel [2001:db8::1]:443 4352E58420E68F5E40BF7C74FADDCCD9D1349413 ' +
 *   'url=https://example.com/path';
 * const placed = bridgeAt(line, { address: '198.51.100.7', port: 443 });
 * console.log(placed.startsWith('webtunnel 198.51.100.7:443 '));
 * ```
 *
 * @throws `ERR_INVALID_ARG_VALUE` for a line or an address that cannot be
 *   used, without the line in the message, since it is a secret.
 */
export function bridgeAt(line: string, address: BridgeAddress): string {
  if (typeof line !== 'string') {
    throw invalidArgType('line', 'of type string', line, true);
  }
  const at = endpointOf(address, 'address');
  try {
    return binding().bridgeAt(line, at);
  } catch (failure) {
    throw fromNative(failure);
  }
}
