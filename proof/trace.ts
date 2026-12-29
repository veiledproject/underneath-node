// Reads the record `strace` makes of a scenario, and finds every sign in it
// that something left the machine outside Tor. The rules are Underneath's
// own proof's, applied to a Node.js program that uses the package as npm
// installs it. The run itself is in `run.ts`; this module only parses and
// checks, so its tests need no network.

import { isIPv4, isIPv6 } from 'node:net';

/**
 * The system calls to record: those that open sockets and files, bind and
 * listen on sockets, report the address the system gave a socket, start
 * programs, and make threads and processes, which tell which descriptor
 * table each call's descriptors belong to.
 */
export const TRACED: string =
  'trace=socket,bind,listen,connect,sendto,sendmsg,sendmmsg,getsockname,' +
  'open,openat,openat2,io_uring_setup,execve,execveat,clone,clone3,fork,vfork';

/** The errors of a connection still under way, which a later call may complete. */
const UNDER_WAY = ['EINPROGRESS', 'EALREADY', 'EAGAIN', 'EINTR'];

/**
 * The proxy address in the environment a scenario runs with. Nothing
 * listens there, and nothing may connect to it.
 */
export const BAIT = '127.0.0.1:9';

/**
 * The socket families whose calls are parsed and checked: IP, Unix
 * sockets, and netlink, which talks only to this machine's kernel. A socket
 * of any other family fails the scenario.
 */
const FAMILIES = ['AF_INET', 'AF_INET6', 'AF_UNIX', 'AF_NETLINK'];

/**
 * Address families that name no peer: `AF_UNSPEC`, which disconnects a
 * datagram socket, and netlink, which reaches only the kernel.
 */
const NO_ONE = ['AF_UNSPEC', 'AF_NETLINK'];

/**
 * The files of a kept state, in the application's folder under the cache
 * folder: the sealed state and the application's onion keys.
 */
const KEPT_FILES = ['tor-state', 'onion-keys'];

/**
 * The in-memory folder where a working folder may be created, besides the
 * temporary folder the scenario is given.
 */
export const SHARED_MEMORY = '/dev/shm';

/**
 * Files that a resolver reads and the package does not. Underneath reads
 * the hosts file itself, so `/etc/hosts` is not listed; glibc's resolver,
 * and the one Node.js has for `node:dns`, read these.
 */
const RESOLVER_FILES = ['/etc/resolv.conf', '/etc/host.conf', '/etc/gai.conf'];

/** The socket of systemd-resolved, which only answers host lookups. */
const RESOLVER_SOCKETS = ['/run/systemd/resolve/'];

/** nscd's socket, which a host or user lookup would try. */
export const NSCD: readonly string[] = ['/var/run/nscd/socket', '/run/nscd/socket'];

/** The files of the system's user database and its search configuration. */
const USER_DATABASE_FILES = ['/etc/passwd', '/etc/group', '/etc/nsswitch.conf'];

/**
 * A recorded system call that the checks care about. Addresses are written
 * as `address:port`, with an IPv6 address in brackets, in one canonical
 * form, so that two spellings of one address compare equal.
 */
export type Call =
  /** An IP socket that is not a stream. */
  | { kind: 'datagram'; line: string }
  /** A raw, packet or ICMP socket. None may ever be created. */
  | { kind: 'raw'; line: string }
  /**
   * The line of a call whose socket family or address the reader does not
   * know or could not parse. It is never assumed to be harmless.
   */
  | { kind: 'unread'; line: string }
  /**
   * A stream connected to an address; `failed` when the system refused the
   * connection at once, so that nothing was reached.
   */
  | { kind: 'connect'; to: string; failed?: true }
  /**
   * A socket that is not a stream, connected to an address. What it sends
   * afterwards is recorded without an address.
   */
  | { kind: 'connectDatagram'; to: string }
  /** A datagram sent to an address. */
  | { kind: 'sendTo'; to: string }
  /** A datagram sent to a Unix socket. */
  | { kind: 'sendLocal'; path: string }
  | { kind: 'connectLocal'; path: string }
  /**
   * The address the system reports for a socket, which a program reads to
   * learn the port it was given.
   */
  | { kind: 'named'; address: string }
  /** The path of a program started. */
  | { kind: 'run'; program: string }
  /** A socket bound to an IP address. */
  | { kind: 'bind'; address: string }
  /**
   * A TCP socket bound to an address at any port, which reaches nothing
   * until it listens or connects. Underneath binds one to learn whether the
   * machine still has the address of a connection.
   */
  | { kind: 'claim'; address: string }
  /** A socket listened on, with the IP address it was bound to, if any. */
  | { kind: 'listen'; address: string | null }
  | { kind: 'open'; path: string }
  /** An `io_uring` instance, whose operations `strace` cannot see. */
  | { kind: 'ioUring' };

/** Returns the file descriptor a call is made on, its first argument. */
function descriptor(argumentsText: string): number | undefined {
  return count(argumentsText.split(/[,)]/)[0]?.trim());
}

/**
 * Returns the file descriptor a call returns, as `strace` writes it after
 * the call.
 */
function returned(line: string): number | undefined {
  const at = line.lastIndexOf(' = ');
  if (at === -1) {
    return undefined;
  }
  return count(line.slice(at + 3).split(/\s+/)[0]);
}

/** Parses a whole number of decimal digits, as Rust parses a `u32`. */
function count(text: string | undefined): number | undefined {
  return text !== undefined && /^\+?\d{1,10}$/.test(text) && Number(text) <= 0xffff_ffff
    ? Number(text)
    : undefined;
}

/**
 * The name given to the end of a call whose start the record does not hold,
 * which {@link calls} keeps as a call that cannot be read.
 */
const UNMATCHED = 'unmatched';

/**
 * Returns the calls of a record, each as one line, with the id of the thread that made it.
 *
 * With `-f`, a call interrupted by another thread's call is written as two
 * lines, `connect(3, … <unfinished ...>` and later `<... connect resumed>)
 * = 0`, each prefixed by its thread id. What the system fills in when the
 * call ends, such as the messages of a `sendmmsg` with their addresses, is
 * on the second line. The two are joined at the position of the second. A
 * call that is never resumed, because the process ended during it, is
 * returned as its first line has it.
 */
function whole(log: string): [string, string][] {
  const lines: [string, string][] = [];
  let unfinished: [string, string][] = [];
  for (const line of log.split('\n')) {
    const text = line.trimStart();
    const digits = /^\d*/.exec(text)?.[0] ?? '';
    const thread = digits;
    const rest = text.slice(digits.length).trimStart();
    if (rest.endsWith('<unfinished ...>')) {
      unfinished = unfinished.filter(([other]) => other !== thread);
      unfinished.push([thread, rest.slice(0, -'<unfinished ...>'.length)]);
      continue;
    }
    const resumed = rest.startsWith('<... ') ? rest.slice('<... '.length) : undefined;
    const split = resumed?.indexOf(' resumed>') ?? -1;
    if (resumed !== undefined && split !== -1) {
      const name = resumed.slice(0, split);
      const end = resumed.slice(split + ' resumed>'.length);
      const at = unfinished.findIndex(([other]) => other === thread);
      if (at !== -1) {
        const [start] = unfinished.splice(at, 1);
        lines.push([thread, (start?.[1] ?? '') + end]);
      } else {
        // The end of a call whose start the record does not hold: kept as
        // a call that cannot be read.
        lines.push([thread, `${UNMATCHED}(${name} resumed>${end}`]);
      }
    } else {
      lines.push([thread, rest]);
    }
  }
  lines.push(...unfinished);
  return lines;
}

/**
 * Returns the family of the address in `argumentsText`, as `strace` writes
 * it, or an empty string if there is none.
 */
function family(argumentsText: string): string {
  const at = argumentsText.indexOf('sa_family=');
  if (at === -1) {
    return '';
  }
  return (argumentsText.slice(at + 'sa_family='.length).split(/[,}]/)[0] ?? '').trim();
}

/** Returns a line of the record, truncated to fit in a message. */
function shown(name: string, rest: string): string {
  const line = Array.from(`${name}(${rest}`);
  return line.length > 300 ? `${line.slice(0, 300).join('')}…` : line.join('');
}

/**
 * Parses `strace`'s record into the calls the checks care about, each from
 * the line where it starts. A call with an address the reader cannot parse,
 * or on a socket of an unknown family, becomes an `unread` call, so that
 * nothing not understood is skipped.
 */
export function calls(log: string): Call[] {
  const found: Call[] = [];
  // The descriptor table of each thread that a clone or fork in the record
  // made: threads made with CLONE_FILES share their parent's, and a new
  // process has its own. Any other thread is of the scenario's process,
  // whose table is 0.
  const tables = new Map<string, number>();
  let nextTable = 1;
  // What each socket is bound to, by its table and file descriptor: an IP
  // address, or `null` for another kind of address, such as a Unix
  // socket's.
  const bound = new Map<string, string | null>();
  // Whether each socket is a stream, by its table and file descriptor.
  const streams = new Map<string, boolean>();
  for (const [thread, line] of whole(log)) {
    const open = line.indexOf('(');
    if (open === -1) {
      // A signal or an exit, which `strace` marks; anything else is a line
      // the reader does not know.
      if (line !== '' && !line.startsWith('---') && !line.startsWith('+++')) {
        found.push({ kind: 'unread', line: shown('', line) });
      }
      continue;
    }
    const table = tables.get(thread) ?? 0;
    const key = (fd: number | undefined): string | undefined =>
      fd === undefined ? undefined : `${String(table)}:${String(fd)}`;
    const name = line.slice(0, open);
    const rest = line.slice(open + 1);
    switch (name) {
      case 'clone':
      case 'clone3':
      case 'fork':
      case 'vfork': {
        const child = returned(rest);
        if (child !== undefined && child !== 0) {
          if (rest.includes('CLONE_FILES')) {
            tables.set(String(child), table);
          } else {
            tables.set(String(child), nextTable);
            nextTable += 1;
          }
        }
        break;
      }
      case 'socket': {
        const domain = (rest.split(/[,)]/)[0] ?? '').trim();
        const ip = domain === 'AF_INET' || domain === 'AF_INET6';
        const stream = rest.includes('SOCK_STREAM');
        // A new socket that reuses a descriptor is not bound yet.
        const socket = key(returned(rest));
        if (socket !== undefined) {
          bound.delete(socket);
          streams.set(socket, stream);
        }
        // An IP stream is TCP: by its protocol given as 0, IPPROTO_IP or
        // IPPROTO_TCP. Any other, such as SCTP, is not read as TCP.
        const protocol = (rest.split(/[,)]/)[2] ?? '').trim();
        const tcp = ['0', 'IPPROTO_IP', 'IPPROTO_TCP'].includes(protocol);
        // Netlink sockets have the raw type, but reach only the kernel.
        const raw =
          domain === 'AF_PACKET' ||
          rest.includes('SOCK_PACKET') ||
          (ip && (rest.includes('SOCK_RAW') || rest.includes('IPPROTO_ICMP')));
        if (raw) {
          found.push({ kind: 'raw', line: rest });
        } else if (!FAMILIES.includes(domain) || (ip && stream && !tcp)) {
          found.push({ kind: 'unread', line: shown(name, rest) });
        } else if (ip && !stream) {
          found.push({ kind: 'datagram', line: rest });
        }
        break;
      }
      case 'bind': {
        const address = socketAddress(rest);
        // The attempt is checked whatever came of it, but only a bind that
        // worked tells where the socket listens.
        const socket = key(descriptor(rest));
        if (socket !== undefined && returned(rest) === 0) {
          bound.set(socket, address ?? null);
        }
        if (address !== undefined) {
          const { bytes, port } = partsOf(address);
          const claim =
            port === 0 &&
            !isUnspecified(bytes) &&
            socket !== undefined &&
            streams.get(socket) === true;
          found.push({ kind: claim ? 'claim' : 'bind', address });
        } else if (!['AF_UNIX', 'AF_NETLINK'].includes(family(rest))) {
          // Not a Unix socket's path or a netlink address.
          found.push({ kind: 'unread', line: shown(name, rest) });
        }
        break;
      }
      case 'listen': {
        const socket = key(descriptor(rest));
        const address = socket === undefined ? undefined : bound.get(socket);
        if (address === undefined) {
          found.push({ kind: 'listen', address: null });
        } else if (address !== null) {
          found.push({ kind: 'listen', address });
        }
        // A Unix socket, which the network cannot reach, is passed over.
        break;
      }
      case 'sendto':
      case 'sendmsg':
      case 'sendmmsg':
        found.push(...sentTo(name, rest));
        break;
      case 'connect': {
        const socket = key(descriptor(rest));
        const stream = socket === undefined ? undefined : streams.get(socket);
        const path = quotedAfter(rest, 'sun_path=');
        const address = socketAddress(rest);
        const error = / = -1 (E[A-Z0-9]+)/.exec(rest)?.[1];
        const failed = error !== undefined && !UNDER_WAY.includes(error);
        if (path !== undefined) {
          found.push({ kind: 'connectLocal', path });
        } else if (address !== undefined) {
          found.push(
            stream === false
              ? { kind: 'connectDatagram', to: address }
              : { kind: 'connect', to: address, ...(failed ? { failed: true as const } : {}) },
          );
        } else if (!NO_ONE.includes(family(rest))) {
          found.push({ kind: 'unread', line: shown(name, rest) });
        }
        break;
      }
      case 'getsockname': {
        const address = socketAddress(rest);
        if (address !== undefined) {
          found.push({ kind: 'named', address });
        }
        break;
      }
      case 'open':
      case 'openat':
      case 'openat2': {
        const path = quotedAfter(rest, '');
        if (path === undefined) {
          // A path the record does not show cannot be known to be harmless.
          found.push({ kind: 'unread', line: shown(name, rest) });
        } else {
          found.push({ kind: 'open', path });
        }
        break;
      }
      case 'execve':
      case 'execveat':
        // A program with no path, such as one run from an open file, cannot
        // be one the scenario named.
        found.push({ kind: 'run', program: quotedAfter(rest, '') ?? '' });
        break;
      case 'io_uring_setup':
        // Node.js's event loop tries to set up an instance at start, for its
        // own use, whether or not the program does anything; the container
        // refuses the call with EPERM. One the system refused exists and
        // hides nothing, so only a call that did not fail is an instance:
        // one that returned a descriptor, or whose end is not in the record.
        if (!rest.includes(' = -1 ')) {
          found.push({ kind: 'ioUring' });
        }
        break;
      case UNMATCHED:
        found.push({ kind: 'unread', line: shown(name, rest) });
        break;
      default:
        break;
    }
  }
  return found;
}

/** Returns the first quoted string after `marker`. */
function quotedAfter(text: string, marker: string): string | undefined {
  const at = text.indexOf(marker);
  if (at === -1) {
    return undefined;
  }
  const rest = text.slice(at + marker.length);
  const open = rest.indexOf('"');
  if (open === -1) {
    return undefined;
  }
  const close = rest.indexOf('"', open + 1);
  return close === -1 ? undefined : rest.slice(open + 1, close);
}

/** Returns the IPv4 or IPv6 address of a call, as `strace` writes it. */
function socketAddress(argumentsText: string): string | undefined {
  const at = argumentsText.indexOf('_port=htons(');
  if (at === -1) {
    return undefined;
  }
  const after = argumentsText.slice(at + '_port=htons('.length);
  const close = after.indexOf(')');
  const port = close === -1 ? undefined : count(after.slice(0, close));
  if (port === undefined || port > 0xffff) {
    return undefined;
  }
  let ip: string | undefined;
  if (argumentsText.includes('sa_family=AF_INET6')) {
    ip = quotedAfter(argumentsText, 'inet_pton(AF_INET6, ');
  } else if (argumentsText.includes('sa_family=AF_INET')) {
    ip = quotedAfter(argumentsText, 'inet_addr(');
  } else {
    return undefined;
  }
  const bytes = ip === undefined ? undefined : parseIp(ip);
  return bytes === undefined ? undefined : formatAddress(bytes, port);
}

/**
 * Returns the destination of each message a sending call sends, as `strace`
 * writes it: one for `sendto` and `sendmsg`, and one per message of a
 * `sendmmsg`. A message on a connected socket has no address and yields
 * nothing.
 */
function sentTo(name: string, argumentsText: string): Call[] {
  const starts: number[] = [];
  for (let at = argumentsText.indexOf('sa_family='); at !== -1;) {
    starts.push(at);
    at = argumentsText.indexOf('sa_family=', at + 1);
  }
  // An address that `strace` could not read is written as a pointer, not as
  // `NULL`: no address read is not the same as no address given.
  let addressless: boolean;
  if (name === 'sendto') {
    // A call `strace` wrote in two parts has a blank before the `)`.
    addressless = false;
    for (let at = argumentsText.indexOf('NULL, 0'); at !== -1;) {
      if (
        argumentsText
          .slice(at + 'NULL, 0'.length)
          .trimStart()
          .startsWith(')')
      ) {
        addressless = true;
      }
      at = argumentsText.indexOf('NULL, 0', at + 1);
    }
  } else {
    addressless = !argumentsText.includes('msg_name=0x');
  }
  if (starts.length === 0 && !addressless) {
    return [{ kind: 'unread', line: shown(name, argumentsText) }];
  }
  // A message among several whose address was not read: the others are
  // read, and this one is kept as a call that cannot be.
  const read: Call[] = [];
  if (name !== 'sendto' && argumentsText.includes('msg_name=0x')) {
    read.push({ kind: 'unread', line: shown(name, argumentsText) });
  }
  starts.forEach((start, index) => {
    const address = argumentsText.slice(start, starts[index + 1] ?? argumentsText.length);
    const to = socketAddress(address);
    const path = quotedAfter(address, 'sun_path=');
    if (to !== undefined) {
      read.push({ kind: 'sendTo', to });
    } else if (path !== undefined) {
      read.push({ kind: 'sendLocal', path });
    } else if (NO_ONE.includes(family(address)) || family(address) === 'AF_UNIX') {
      // The kernel, or the unnamed peer of a socket pair.
    } else {
      read.push({ kind: 'unread', line: shown(name, argumentsText) });
    }
  });
  return read;
}

// Addresses: an IP address is its bytes, 4 for IPv4 and 16 for IPv6, and a
// socket address is written in one form, so that every spelling of an
// address in the record and in the relay list compares equal.

/** Returns the bytes of an IPv4 or IPv6 address, or nothing. */
function parseIp(text: string): number[] | undefined {
  if (isIPv4(text)) {
    return text.split('.').map(Number);
  }
  if (!isIPv6(text) || text.includes('%')) {
    return undefined;
  }
  // An IPv4 address at the end is written as the two words it stands for.
  const groups = text.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) =>
    [((Number(a) << 8) | Number(b)).toString(16), ((Number(c) << 8) | Number(d)).toString(16)].join(
      ':',
    ),
  );
  const [head = '', rest] = groups.split('::');
  const words = (part: string | undefined): number[] =>
    part === undefined || part === '' ? [] : part.split(':').map((word) => parseInt(word, 16));
  const before = words(head);
  const after = words(rest);
  const middle =
    rest === undefined ? [] : new Array<number>(8 - before.length - after.length).fill(0);
  const all = [...before, ...middle, ...after];
  if (all.length !== 8) {
    return undefined;
  }
  return all.flatMap((word) => [word >> 8, word & 0xff]);
}

/** Writes an address and port in the reader's one form. */
function formatAddress(bytes: readonly number[], port: number): string {
  if (bytes.length === 4) {
    return `${bytes.join('.')}:${String(port)}`;
  }
  const words: number[] = [];
  for (let at = 0; at < 16; at += 2) {
    words.push(((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0));
  }
  // The longest run of two or more zero words is written as `::`, the first
  // if two are as long, as RFC 5952 sets out.
  let best = -1;
  let length = 0;
  for (let at = 0; at < 8;) {
    let end = at;
    while (end < 8 && words[end] === 0) {
      end += 1;
    }
    if (end - at > length && end - at >= 2) {
      best = at;
      length = end - at;
    }
    at = end === at ? at + 1 : end;
  }
  const hex = (part: number[]): string => part.map((word) => word.toString(16)).join(':');
  const written =
    best === -1 ? hex(words) : `${hex(words.slice(0, best))}::${hex(words.slice(best + length))}`;
  return `[${written}]:${String(port)}`;
}

/**
 * Parses a socket address written as `address:port`, or `[address]:port`
 * for IPv6, into the reader's one form.
 */
export function parseSocketAddress(text: string): string | undefined {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(text);
  const ip = match?.[1] ?? match?.[2];
  const port = Number(match?.[3]);
  if (ip === undefined || port > 0xffff) {
    return undefined;
  }
  const bytes = parseIp(ip);
  if (bytes === undefined || (match?.[1] !== undefined) !== (bytes.length === 16)) {
    return undefined;
  }
  return formatAddress(bytes, port);
}

/** The parts of an address in the reader's form. */
function partsOf(address: string): { bytes: number[]; port: number } {
  const at = address.lastIndexOf(':');
  const ip = address.slice(0, at).replace(/^\[|\]$/g, '');
  return { bytes: parseIp(ip) ?? [], port: Number(address.slice(at + 1)) };
}

/** Returns the IPv4 address an IPv4-mapped IPv6 address holds, if it is one. */
function mapped(bytes: readonly number[]): number[] | undefined {
  const prefix = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff];
  return bytes.length === 16 && prefix.every((byte, at) => bytes[at] === byte)
    ? bytes.slice(12)
    : undefined;
}

/** Returns whether an address is in a private range, which is reached directly. */
function isPrivate(bytes: readonly number[]): boolean {
  const [a = 0, b = 0] = bytes;
  if (bytes.length === 4) {
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      a === 127 ||
      (a === 169 && b === 254)
    );
  }
  const v4 = mapped(bytes);
  if (v4 !== undefined) {
    return isPrivate(v4);
  }
  return isLoopback(bytes) || (a & 0xfe) === 0xfc || (a === 0xfe && (b & 0xc0) === 0x80);
}

/** Returns whether an address is a loopback address, as Rust's `IpAddr` says. */
function isLoopback(bytes: readonly number[]): boolean {
  if (bytes.length === 4) {
    return bytes[0] === 127;
  }
  return bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
}

/** Returns whether an address is the unspecified address, every interface. */
function isUnspecified(bytes: readonly number[]): boolean {
  return bytes.every((byte) => byte === 0);
}

/** Returns whether two addresses in the reader's form have the same IP. */
function sameIp(one: string, other: string): boolean {
  return partsOf(one).bytes.join('.') === partsOf(other).bytes.join('.');
}

/** What a scenario allows besides Tor. */
export interface Allowed {
  /** Private addresses it connects to and listens on. */
  connections?: readonly string[];
  /** Private addresses it sends datagrams to and receives them on. */
  datagrams?: readonly string[];
  /**
   * The local ports it binds Tor's relay connections to, on every
   * interface, since those connections leave this machine, from the first
   * to the last.
   */
  relayPorts?: readonly [number, number];
  /**
   * Whether it runs a pluggable transport, whose program listens on a
   * loopback address for the Tor client to connect to.
   */
  transport?: boolean;
  /** The paths of the programs it starts, such as a transport's. */
  programs?: readonly string[];
  /**
   * The public addresses it names and reaches through Tor. None may be a
   * relay's, or a direct connection there would pass for one of Tor's.
   */
  throughTor?: readonly string[];
  /**
   * The applications whose state it keeps, and whose sealed state and onion
   * keys it may leave in the cache folder.
   */
  kept?: readonly string[];
  /** The files it writes in its home folder, which it may leave there. */
  left?: readonly string[];
}

/** Returns what is wrong with the calls of one run, if anything. */
export function leaks(
  recorded: readonly Call[],
  relays: ReadonlySet<string>,
  allowed: Allowed,
): string[] {
  const wrong: string[] = [];
  const connections = allowed.connections ?? [];
  const datagrams = allowed.datagrams ?? [];
  const programs = allowed.programs ?? [];
  const transport = allowed.transport ?? false;
  const isNamed = (address: string): boolean =>
    (transport && isLoopback(partsOf(address).bytes)) ||
    [...connections, ...datagrams].some((named) => sameIp(named, address));
  // The loopback addresses the system gave this run's sockets. A
  // transport's program reads the one it listens on, to tell the Tor client
  // where to connect.
  const given = new Set(
    recorded.flatMap((call) =>
      call.kind === 'named' && isLoopback(partsOf(call.address).bytes) ? [call.address] : [],
    ),
  );
  for (const call of recorded) {
    switch (call.kind) {
      case 'raw':
        wrong.push(`a raw or packet socket: ${call.line}`);
        break;
      case 'unread':
        wrong.push(
          `a call the record does not let be read, which is not taken for harmless: ${call.line}`,
        );
        break;
      case 'run':
        if (!programs.includes(call.program)) {
          wrong.push(
            `started the program ${JSON.stringify(call.program)}, which the scenario did not name`,
          );
        }
        break;
      case 'named':
        break;
      case 'connectDatagram': {
        if (call.to === BAIT) {
          wrong.push(`connected to ${call.to}, where the proxy settings of the environment lead`);
        } else if (!(isPrivate(partsOf(call.to).bytes) && datagrams.includes(call.to))) {
          // What it sends afterwards is recorded without an address, so the
          // address it is connected to is where it sends.
          wrong.push(
            `connected a socket that is not TCP to ${call.to}, which it was not asked to send to`,
          );
        }
        break;
      }
      case 'sendLocal':
        wrong.push(
          `sent a datagram to the Unix socket ${call.path}, which the scenario did not name`,
        );
        break;
      case 'datagram':
        if (datagrams.length === 0) {
          wrong.push(`a socket that is not TCP: ${call.line}`);
        }
        break;
      case 'sendTo':
        if (!(isPrivate(partsOf(call.to).bytes) && datagrams.includes(call.to))) {
          wrong.push(`a datagram to ${call.to}, which it was not asked to send to`);
        }
        break;
      case 'bind': {
        const { bytes, port } = partsOf(call.address);
        if (isUnspecified(bytes)) {
          // A datagram's route is probed from a socket bound to port 0 on
          // every interface, which is dropped without sending.
          const probe = port === 0 && datagrams.length > 0;
          const toARelay =
            allowed.relayPorts !== undefined &&
            port >= allowed.relayPorts[0] &&
            port <= allowed.relayPorts[1];
          if (!(probe || toARelay)) {
            wrong.push(`bound a socket to every interface, at ${call.address}`);
          }
        } else if (isPrivate(bytes)) {
          if (!isNamed(call.address)) {
            wrong.push(`bound a socket to ${call.address}, a private address it was not asked for`);
          }
        } else {
          wrong.push(`bound a socket to ${call.address}, a public address`);
        }
        break;
      }
      case 'claim':
        // What the socket then does is checked where it listens or connects.
        break;
      case 'listen':
        if (call.address === null) {
          wrong.push('listened on a socket bound to no address, which is every interface');
        } else if (!isPrivate(partsOf(call.address).bytes)) {
          wrong.push(`listened on ${call.address}, which is no private address`);
        } else if (!isNamed(call.address)) {
          wrong.push(`listened on ${call.address}, a private address it was not asked for`);
        }
        break;
      case 'ioUring':
        wrong.push('an io_uring instance, which strace cannot see into');
        break;
      case 'open':
        if (RESOLVER_FILES.includes(call.path)) {
          wrong.push(`opened the resolver's ${call.path}`);
        } else if (USER_DATABASE_FILES.includes(call.path)) {
          wrong.push(
            `opened ${call.path}, which a lookup in the user database reads, beyond the one ` +
              'lookup of the user as the Tor client starts',
          );
        }
        break;
      case 'connectLocal':
        if (RESOLVER_SOCKETS.some((socket) => call.path.startsWith(socket))) {
          wrong.push(`connected to a resolver service at ${call.path}`);
        } else {
          wrong.push(`connected to the Unix socket ${call.path}, which the scenario did not name`);
        }
        break;
      case 'connect': {
        const { bytes, port } = partsOf(call.to);
        if (call.to === BAIT) {
          wrong.push(`connected to ${call.to}, where the proxy settings of the environment lead`);
        } else if (port === 53 && !relays.has(call.to)) {
          // Some relays use port 53 as their onion router port.
          wrong.push(`connected to port 53 at ${call.to}`);
        } else if (isPrivate(bytes)) {
          // Connecting a datagram socket sends nothing, and the same holds
          // for probing the route to it. A transport's program is reached
          // only at an address the system gave a socket of this run, and
          // nowhere else on loopback.
          const toTransport = transport && given.has(call.to);
          if (!toTransport && !connections.includes(call.to) && !datagrams.includes(call.to)) {
            wrong.push(`connected to ${call.to}, a private address it was not asked for`);
          }
        } else if (!relays.has(call.to)) {
          wrong.push(`connected to ${call.to}, which is not a Tor relay`);
        }
        break;
      }
    }
  }
  return wrong;
}

/**
 * Returns `recorded` without the single user lookup the Tor client makes at
 * startup: the first open of each file of the user database, and attempts
 * on nscd's socket, which the run has checked does not exist, so nothing
 * answers there. A second open of a file is another lookup, and is kept.
 * The system library decides how often it tries nscd's socket for one
 * lookup, so the attempts are not counted: a host lookup that finds no nscd
 * goes on to read the resolver's files, which reveals it.
 */
export function withoutTorsUserLookup(recorded: readonly Call[]): Call[] {
  const opened = new Set<string>();
  return recorded.filter((call) => {
    if (call.kind === 'open' && USER_DATABASE_FILES.includes(call.path)) {
      if (opened.has(call.path)) {
        return true;
      }
      opened.add(call.path);
      return false;
    }
    return !(call.kind === 'connectLocal' && NSCD.includes(call.path));
  });
}

/**
 * The files Node.js's own resolver, c-ares, reads when `node:dns` is loaded,
 * in the order it reads them. Loading the module sets up its default
 * resolver, which reads its configuration and asks nothing: the `idle`
 * scenario, which connects nowhere, shows it. A program that imports the
 * package may load `node:dns` through Node's own modules, and then reads
 * them once.
 */
const NODES_RESOLVER_SETUP = ['/etc/resolv.conf', '/etc/nsswitch.conf'];

/**
 * Returns `recorded` without the one reading of its configuration that
 * Node.js's resolver makes when `node:dns` is loaded: the first open of
 * `/etc/resolv.conf`, if the next call is the open of `/etc/nsswitch.conf`.
 * Anything else stays: a second reading is a second resolver, and a lookup
 * through either needs a socket that is not TCP, or a connection to a
 * resolver's or nscd's socket, which the checks find on their own.
 */
export function withoutNodesResolverSetup(recorded: readonly Call[]): Call[] {
  const at = recorded.findIndex(
    (call) => call.kind === 'open' && call.path === NODES_RESOLVER_SETUP[0],
  );
  const next = recorded[at + 1];
  if (at === -1 || next?.kind !== 'open' || next.path !== NODES_RESOLVER_SETUP[1]) {
    return [...recorded];
  }
  return [...recorded.slice(0, at), ...recorded.slice(at + 2)];
}

/**
 * Returns `recorded` without the scenario's own start, the run of `program`
 * that `strace` makes first. Returns nothing if the record does not begin
 * with it, since such a record cannot be trusted to have been parsed
 * correctly.
 */
export function withoutItsStart(
  recorded: readonly Call[],
  program: string,
): readonly Call[] | undefined {
  const [first, ...rest] = recorded;
  return first?.kind === 'run' && first.program === program ? rest : undefined;
}

/**
 * Returns what a run left behind that it should not have.
 *
 * `left` holds every file and folder under the scenario's home, cache and
 * temporary folders, relative to the home and with folders ending in `/`,
 * and the full paths of new entries in the in-memory folder. A kept state
 * may leave its files in the application's folder, and a scenario its own
 * files. Nothing else may remain, including working folders.
 */
export function leftBehind(left: readonly string[], allowed: Allowed): string[] {
  const kept = allowed.kept ?? [];
  const own = allowed.left ?? [];
  return left
    .filter((path) => {
      // An application's state on a private network is kept under its name
      // followed by `.private-` and a part of the network's.
      const isKept = kept.some((application) => {
        if (!path.startsWith('cache/')) {
          return false;
        }
        const rest = path.slice('cache/'.length);
        const slash = rest.indexOf('/');
        if (slash === -1) {
          return false;
        }
        const folder = rest.slice(0, slash);
        const file = rest.slice(slash + 1);
        const itsOwn =
          folder === application ||
          (folder.startsWith(`${application}.private-`) &&
            /^[0-9a-fA-F]+$/.test(folder.slice(`${application}.private-`.length)));
        return itsOwn && (file === '' || KEPT_FILES.includes(file));
      });
      return !(isKept || own.includes(path));
    })
    .map((path) => `left ${path} behind`);
}

/**
 * Returns the onion router addresses in an answer of the Tor Project's
 * Onionoo service, in the reader's form.
 */
export function relayAddresses(details: string): Set<string> {
  const found = new Set<string>();
  const parsed = JSON.parse(details) as { relays?: { or_addresses?: unknown }[] };
  for (const relay of parsed.relays ?? []) {
    const addresses = Array.isArray(relay.or_addresses) ? relay.or_addresses : [];
    for (const item of addresses) {
      const address = typeof item === 'string' ? parseSocketAddress(item) : undefined;
      if (address !== undefined) {
        found.add(address);
      }
    }
  }
  return found;
}
