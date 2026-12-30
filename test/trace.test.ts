// The traced proof's reading and checking of a record, offline, against
// recorded lines: what `strace` writes, what is a leak, and what a run may
// leave behind.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { chosen, SCENARIOS } from '../proof/scenarios.ts';
import {
  type Allowed,
  type Call,
  calls,
  leaks,
  leftBehind,
  parseSocketAddress,
  relayAddresses,
  withoutItsStart,
  withoutNodesResolverSetup,
  withoutTorsUserLookup,
} from '../proof/trace.ts';

const none: Allowed = {};
const connect = (to: string): Call => ({ kind: 'connect', to });
const open = (path: string): Call => ({ kind: 'open', path });
const bind = (address: string): Call => ({ kind: 'bind', address });
const run = (program: string): Call => ({ kind: 'run', program });

describe('the record', () => {
  it('is read into the calls that matter', () => {
    const log = `\
123 socket(AF_INET, SOCK_DGRAM|SOCK_CLOEXEC, IPPROTO_IP) = 5
123 connect(7, {sa_family=AF_INET, sin_port=htons(9001), sin_addr=inet_addr("198.51.100.7")}, 16) = -1 EINPROGRESS
124 connect(8, {sa_family=AF_UNIX, sun_path="/run/nscd/socket"}, 110) = -1 ENOENT
124 sendto(5, "x", 1, 0, {sa_family=AF_INET6, sin6_port=htons(53), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2001:db8::1", &sin6_addr), sin6_scope_id=0}, 28) = 1
125 openat(AT_FDCWD, "/etc/resolv.conf", O_RDONLY|O_CLOEXEC) = 3
126 io_uring_setup(8, {}) = 9
126 sendmmsg(5, [{msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("127.0.0.1")}, msg_namelen=16, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}, {msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("203.0.113.9")}, msg_namelen=16, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}], 2, 0) = 2
127 sendmsg(9, {msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 1
127 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC, IPPROTO_TCP) = 11
127 bind(11, {sa_family=AF_INET, sin_port=htons(47001), sin_addr=inet_addr("127.0.0.1")}, 16) = 0
127 listen(11, 1024) = 0
128 socket(AF_INET6, SOCK_STREAM|SOCK_CLOEXEC, IPPROTO_TCP) = 12
128 bind(12, {sa_family=AF_INET6, sin6_port=htons(80), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "::", &sin6_addr), sin6_scope_id=0}, 28) = 0
128 listen(12, 128) = 0
129 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC, IPPROTO_TCP) = 11
129 listen(11, 128) = 0
130 socket(AF_UNIX, SOCK_STREAM|SOCK_CLOEXEC, 0) = 13
130 bind(13, {sa_family=AF_UNIX, sun_path="/tmp/proof.sock"}, 18) = 0
130 listen(13, 128) = 0
`;
    assert.deepEqual(calls(log), [
      { kind: 'datagram', line: 'AF_INET, SOCK_DGRAM|SOCK_CLOEXEC, IPPROTO_IP) = 5' },
      connect('198.51.100.7:9001'),
      { kind: 'connectLocal', path: '/run/nscd/socket' },
      { kind: 'sendTo', to: '[2001:db8::1]:53' },
      open('/etc/resolv.conf'),
      { kind: 'ioUring' },
      // Each message of a call that sends several.
      { kind: 'sendTo', to: '127.0.0.1:53' },
      { kind: 'sendTo', to: '203.0.113.9:53' },
      bind('127.0.0.1:47001'),
      { kind: 'listen', address: '127.0.0.1:47001' },
      bind('[::]:80'),
      { kind: 'listen', address: '[::]:80' },
      // A new socket that reuses a bound descriptor is not bound.
      { kind: 'listen', address: null },
    ]);
  });

  it('joins a call written in two lines', () => {
    // `strace` writes the messages of a `sendmmsg` when the call ends, on the
    // line that resumes it, but a `connect`'s address when it starts.
    const log = `
201 sendmmsg(5,  <unfinished ...>
202 connect(7, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("203.0.113.5")}, 16 <unfinished ...>
201 <... sendmmsg resumed>[{msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("198.51.100.1")}, msg_namelen=16, msg_iov=[{iov_base="q", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}, {msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("198.51.100.2")}, msg_namelen=16, msg_iov=[{iov_base="q", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}], 2, MSG_NOSIGNAL) = 2
202 <... connect resumed>) = -1 EINPROGRESS (Operation now in progress)
204 connect(8, {sa_family=AF_INET, sin_port=htons(80), sin_addr=inet_addr("203.0.113.6")}, 16 <unfinished ...>
204 +++ killed by SIGKILL +++
`;
    assert.deepEqual(calls(log), [
      { kind: 'sendTo', to: '198.51.100.1:53' },
      { kind: 'sendTo', to: '198.51.100.2:53' },
      connect('203.0.113.5:443'),
      // Never resumed, so read from the line it started on.
      connect('203.0.113.6:80'),
    ]);
  });

  it('keeps what it does not know, and it fails', () => {
    const log = `
300 execve("/usr/local/bin/node", ["node", "programs/idle.ts"], 0x7ffd10 /* 9 vars */) = 0
300 socket(AF_INET, SOCK_RAW, IPPROTO_ICMP) = 3
300 socket(AF_PACKET, SOCK_DGRAM, htons(ETH_P_ALL)) = 4
300 socket(AF_INET6, SOCK_DGRAM|SOCK_CLOEXEC, IPPROTO_ICMPV6) = 15
300 socket(AF_VSOCK, SOCK_STREAM, 0) = 5
300 connect(5, {sa_family=AF_VSOCK, svm_cid=VMADDR_CID_HOST, svm_port=0x50}, 16) = 0
300 connect(6, {sa_family=AF_INET, sin_port=htons(443), sin_addr=0x7f000001}, 16) = 0
300 connect(7, 0x7ffc1234, 16) = -1 EFAULT (Bad address)
300 bind(8, {sa_family=AF_PACKET, sll_protocol=htons(ETH_P_ALL), sll_ifindex=if_nametoindex("eth0"), sll_hatype=ARPHRD_NETROM, sll_pkttype=PACKET_HOST, sll_halen=0}, 20) = 0
300 sendto(9, "x", 1, 0, {sa_family=AF_PACKET, sll_protocol=htons(ETH_P_IP), sll_ifindex=if_nametoindex("eth0"), sll_hatype=ARPHRD_NETROM, sll_pkttype=PACKET_HOST, sll_halen=0}, 20) = 1
300 connect(16, {sa_family=AF_UNIX}, 2) = -1 EINVAL (Invalid argument)
`;
    const read = calls(log);
    assert.equal(read.length, 11, JSON.stringify(read));
    assert.deepEqual(read[0], run('/usr/local/bin/node'));
    assert.deepEqual(
      read.slice(1, 4).map((call) => call.kind),
      ['raw', 'raw', 'raw'],
    );
    for (const unread of read.slice(4)) {
      assert.equal(unread.kind, 'unread', JSON.stringify(unread));
    }
    const vsock = read[5];
    assert.ok(vsock?.kind === 'unread' && vsock.line.startsWith('connect(5, {sa_family=AF_VSOCK'));
    // Each of these fails every scenario, including one that sends datagrams
    // and one that runs a transport.
    const relays = new Set<string>();
    for (const allowed of [none, { datagrams: ['127.0.0.1:47003'] }, { transport: true }]) {
      assert.equal(leaks(read.slice(1), relays, allowed).length, 10);
    }
    // A long line is truncated, not dropped.
    const long = calls(`connect(5, {sa_family=AF_VSOCK, ${'x'.repeat(900)}}, 16) = 0`);
    assert.equal(long.length, 1);
    assert.ok(long[0]?.kind === 'unread' && Array.from(long[0].line).length < 320);
  });

  it('learns nothing of where a socket listens from a failed bind', () => {
    const read = calls(`
300 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC, IPPROTO_TCP) = 3
300 bind(3, {sa_family=AF_INET, sin_port=htons(1234), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EADDRINUSE (Address already in use)
300 listen(3, 128) = 0
`);
    assert.deepEqual(read, [bind('127.0.0.1:1234'), { kind: 'listen', address: null }]);
    // The listen on a socket bound nowhere fails the scenario.
    assert.equal(leaks(read.slice(1), new Set(), none).length, 1);
  });

  it('allows a TCP socket bound at any port, and checks what it then does', () => {
    const relays = new Set(['198.51.100.7:9001']);
    const stream = '300 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC, IPPROTO_TCP) = 3\n';
    const at = (address: string, port: number): string =>
      `300 bind(3, {sa_family=AF_INET, sin_port=htons(${String(port)}), sin_addr=inet_addr("${address}")}, 16) = 0\n`;
    const claimed = calls(`${stream}${at('172.17.0.2', 0)}`);
    assert.deepEqual(claimed, [{ kind: 'claim', address: '172.17.0.2:0' }]);
    assert.deepEqual(leaks(claimed, relays, none), []);
    const to = (address: string): string =>
      `300 connect(3, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("${address}")}, 16) = 0\n`;
    for (const leak of [
      // It listens, or connects outside Tor.
      `${stream}${at('172.17.0.2', 0)}300 listen(3, 128) = 0\n`,
      `${stream}${at('203.0.113.1', 0)}300 listen(3, 128) = 0\n`,
      `${stream}${at('172.17.0.2', 0)}${to('203.0.113.1')}`,
      `${stream}${at('172.17.0.2', 0)}${to('172.17.0.3')}`,
      // A port of its own, every interface, or a socket not seen made.
      `${stream}${at('172.17.0.2', 8080)}`,
      `${stream}${at('0.0.0.0', 0)}`,
      at('172.17.0.2', 0),
    ]) {
      assert.equal(leaks(calls(leak), relays, none).length, 1, leak);
    }
    // A datagram socket is no claim.
    const datagram = stream.replace('SOCK_STREAM', 'SOCK_DGRAM').replace('IPPROTO_TCP', '0');
    const probe = calls(`${datagram}${at('172.17.0.2', 0)}`);
    assert.equal(leaks(probe, relays, none).length, 2);
  });

  it('keeps a send to an address it could not read, and it fails', () => {
    const read = calls(`
300 sendto(9, "x", 1, 0, 0x7ffc1234, 16) = 1
300 sendmsg(9, {msg_name=0x7ffc1234, msg_namelen=16, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 1
300 <... connect resumed>) = 0
`);
    assert.equal(read.length, 3, JSON.stringify(read));
    assert.ok(read.every((call) => call.kind === 'unread'));
    // In a batch, a message whose address was read does not hide one whose
    // address was not.
    const mixed = calls(
      '300 sendmmsg(9, [{msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("10.0.0.1")}, msg_namelen=16, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}, {msg_hdr={msg_name=0x7ffc1234, msg_namelen=16, msg_iov=[{iov_base="y", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}], 2, 0) = 2',
    );
    assert.ok(mixed.some((call) => call.kind === 'unread'));
    assert.ok(mixed.some((call) => call.kind === 'sendTo'));
  });

  it('passes over what names no one', () => {
    // Netlink talks only to this machine's kernel, an address with no family
    // disconnects a datagram socket, and a message on a connected socket or
    // a socket pair has no destination address.
    const log = `
300 socket(AF_NETLINK, SOCK_RAW|SOCK_CLOEXEC, NETLINK_ROUTE) = 10
300 bind(10, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 0
300 sendto(10, [{nlmsg_len=20, nlmsg_type=RTM_GETADDR, nlmsg_flags=NLM_F_REQUEST|NLM_F_DUMP, nlmsg_seq=1, nlmsg_pid=0}, {ifa_family=AF_UNSPEC}], 20, 0, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 20
300 connect(10, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 0
300 connect(11, {sa_family=AF_UNSPEC, sa_data="\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0\\0"}, 16) = 0
300 sendto(12, "x", 1, MSG_NOSIGNAL, NULL, 0) = 1
300 sendto(12, "x", 1, MSG_NOSIGNAL, NULL, 0 )             = 1
300 sendmsg(13, {msg_name={sa_family=AF_UNIX}, msg_namelen=2, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 1
300 socket(AF_UNIX, SOCK_DGRAM|SOCK_CLOEXEC, 0) = 14
300 bind(14, {sa_family=AF_UNIX, sun_path="/tmp/proof.sock"}, 18) = 0
300 getsockname(14, {sa_family=AF_UNIX, sun_path="/tmp/proof.sock"}, [112 => 18]) = 0
`;
    assert.deepEqual(calls(log), []);
  });

  it('takes an io_uring the system refused for no instance, and any other for one', () => {
    // Node.js tries this at start; the container refuses it.
    const refused =
      '10    io_uring_setup(256, {flags=IORING_SETUP_NO_SQARRAY, sq_thread_cpu=0, sq_thread_idle=0}) = -1 EPERM (Operation not permitted)';
    assert.deepEqual(calls(refused), []);
    assert.deepEqual(
      calls(
        '10    io_uring_setup(256, {flags=IORING_SETUP_NO_SQARRAY, sq_thread_cpu=0, sq_thread_idle=0}) = 21',
      ),
      [{ kind: 'ioUring' }],
    );
    // One whose end the record does not hold may have worked.
    assert.deepEqual(calls('10    io_uring_setup(256, {} <unfinished ...>'), [{ kind: 'ioUring' }]);
    assert.equal(leaks([{ kind: 'ioUring' }], new Set(), none).length, 1);
  });

  it('writes every spelling of an address in one form', () => {
    for (const [given, form] of [
      ['192.0.2.1:9001', '192.0.2.1:9001'],
      ['[2001:DB8:0:0:0:0:0:7]:443', '[2001:db8::7]:443'],
      ['[2001:db8:0:0:1:0:0:1]:443', '[2001:db8::1:0:0:1]:443'],
      ['[::ffff:192.0.2.1]:80', '[::ffff:c000:201]:80'],
      ['[::]:0', '[::]:0'],
      ['[::1]:9', '[::1]:9'],
    ] as const) {
      assert.equal(parseSocketAddress(given), form, given);
    }
    for (const wrong of [
      '192.0.2.1',
      '192.0.2.1:70000',
      '2001:db8::7:443',
      '[192.0.2.1]:80',
      'x:1',
    ]) {
      assert.equal(parseSocketAddress(wrong), undefined, wrong);
    }
    const read = calls(
      '1 connect(3, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2001:db8:0::7", &sin6_addr), sin6_scope_id=0}, 28) = 0',
    );
    assert.deepEqual(read, [connect('[2001:db8::7]:443')]);
  });
});

describe('what leaks', () => {
  const relay = '198.51.100.7:9001';
  const relays = new Set([relay]);
  const local = '127.0.0.1:47003';
  const datagrams: Allowed = { datagrams: [local] };

  it('is found', () => {
    assert.deepEqual(leaks([connect(relay)], relays, none), []);
    for (const leak of [
      connect('203.0.113.1:443'),
      connect('203.0.113.1:53'),
      connect('127.0.0.1:8080'),
      { kind: 'datagram', line: 'AF_INET, SOCK_DGRAM' },
      { kind: 'sendTo', to: '127.0.0.1:53' },
      { kind: 'connectLocal', path: '/run/systemd/resolve/io.systemd.Resolve' },
      { kind: 'connectLocal', path: '/var/run/dbus/system_bus_socket' },
      open('/etc/resolv.conf'),
      open('/etc/passwd'),
      { kind: 'ioUring' },
      bind('0.0.0.0:0'),
      bind('[::]:8080'),
      bind('127.0.0.1:8080'),
      bind('203.0.113.1:8080'),
      { kind: 'listen', address: null },
      { kind: 'listen', address: '0.0.0.0:8080' },
      { kind: 'listen', address: '203.0.113.1:8080' },
      { kind: 'listen', address: '127.0.0.1:8080' },
    ] satisfies Call[]) {
      assert.equal(leaks([leak], relays, none).length, 1, JSON.stringify(leak));
    }
    // Underneath reads the hosts file itself.
    assert.deepEqual(leaks([open('/etc/hosts')], relays, none), []);
  });

  it('allows datagrams only where the scenario sends them', () => {
    assert.deepEqual(
      leaks(
        [
          { kind: 'datagram', line: 'AF_INET, SOCK_DGRAM' },
          { kind: 'sendTo', to: local },
        ],
        relays,
        datagrams,
      ),
      [],
    );
    assert.equal(leaks([{ kind: 'sendTo', to: '1.1.1.1:53' }], relays, datagrams).length, 1);
    // Connecting a datagram socket to its allowed destination is not a leak;
    // connecting it elsewhere on the local network is.
    assert.deepEqual(leaks([connect(local)], relays, datagrams), []);
    assert.equal(leaks([connect('127.0.0.1:47099')], relays, datagrams).length, 1);
  });

  it('allows a bind only where the scenario listens, probes or gave the ports', () => {
    const listener: Allowed = { connections: [local] };
    assert.deepEqual(
      leaks(
        [bind(local), { kind: 'listen', address: local }, bind('127.0.0.1:0')],
        relays,
        listener,
      ),
      [],
    );
    const probe = bind('0.0.0.0:0');
    assert.deepEqual(leaks([probe], relays, datagrams), []);
    assert.equal(leaks([probe], relays, listener).length, 1);
    const fromAPort = bind('0.0.0.0:45007');
    const relayPorts: Allowed = { relayPorts: [45000, 45999] };
    assert.deepEqual(leaks([fromAPort], relays, relayPorts), []);
    assert.equal(leaks([fromAPort], relays, datagrams).length, 1);
    assert.equal(leaks([bind('0.0.0.0:46000')], relays, relayPorts).length, 1);
  });

  it("allows the Tor client's one lookup of the user, and no second", () => {
    // The first open of each file of the user database is allowed. A second
    // open is another lookup, and is reported.
    const lookup: Call[] = [
      open('/etc/nsswitch.conf'),
      open('/etc/passwd'),
      { kind: 'connectLocal', path: '/run/nscd/socket' },
      connect(relay),
    ];
    assert.deepEqual(withoutTorsUserLookup(lookup), [connect(relay)]);
    const kept = withoutTorsUserLookup([...lookup, open('/etc/passwd'), open('/etc/group')]);
    assert.deepEqual(kept, [connect(relay), open('/etc/passwd')]);
    assert.equal(leaks(kept, relays, none).length, 1);
  });

  it("allows Node's resolver to read its configuration once, as node:dns loads", () => {
    const setup = [open('/etc/resolv.conf'), open('/etc/nsswitch.conf')];
    const loaded = [open('/proof/node_modules/undici/lib/interceptor/dns.js'), ...setup];
    assert.deepEqual(withoutNodesResolverSetup([...loaded, connect(relay)]), [
      loaded[0],
      connect(relay),
    ]);
    // A second reading is a second resolver, and is kept; so is the
    // resolver's file read alone, as a lookup of the system's reads it.
    const twice = withoutNodesResolverSetup([...setup, ...setup]);
    assert.deepEqual(twice, setup);
    assert.equal(leaks(withoutTorsUserLookup(twice), relays, none).length, 1);
    for (const alone of [
      [open('/etc/resolv.conf')],
      [open('/etc/resolv.conf'), open('/etc/host.conf'), open('/etc/nsswitch.conf')],
      [open('/etc/nsswitch.conf'), open('/etc/resolv.conf')],
    ]) {
      assert.deepEqual(withoutNodesResolverSetup(alone), alone);
      assert.ok(leaks(withoutTorsUserLookup(alone), relays, none).length > 0);
    }
  });

  it('lets a socket that is not TCP connect only where the scenario sends', () => {
    const read = calls(`
300 socket(AF_INET, SOCK_DGRAM|SOCK_CLOEXEC, IPPROTO_IP) = 12
300 connect(12, {sa_family=AF_INET, sin_port=htons(9001), sin_addr=inet_addr("198.51.100.7")}, 16) = 0
300 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC, IPPROTO_TCP) = 12
300 connect(12, {sa_family=AF_INET, sin_port=htons(9001), sin_addr=inet_addr("198.51.100.7")}, 16) = 0
300 sendto(14, "x", 1, 0, {sa_family=AF_UNIX, sun_path="/dev/log"}, 110) = 1
`);
    assert.deepEqual(read.slice(1), [
      { kind: 'connectDatagram', to: relay },
      // The same descriptor, reused for a stream by a later call.
      connect(relay),
      { kind: 'sendLocal', path: '/dev/log' },
    ]);
    // A datagram socket connected to a relay's address sends there without
    // an address in the record, so no scenario may reach a relay this way.
    for (const allowed of [none, datagrams]) {
      assert.equal(leaks([{ kind: 'connectDatagram', to: relay }], relays, allowed).length, 1);
      assert.equal(leaks([{ kind: 'sendLocal', path: '/dev/log' }], relays, allowed).length, 1);
    }
    assert.deepEqual(leaks([connect(relay)], relays, datagrams), []);
    assert.deepEqual(leaks([{ kind: 'connectDatagram', to: local }], relays, datagrams), []);
    assert.equal(leaks([{ kind: 'connectDatagram', to: local }], relays, none).length, 1);
  });

  it('allows a program only where the scenario names it', () => {
    const read = calls(`
300 execve("/usr/local/bin/node", ["node", "programs/net.ts"], 0x7ffd10 /* 9 vars */) = 0
301 execve("/usr/bin/obfs4proxy", ["/usr/bin/obfs4proxy"], 0x55d0 /* 30 vars */ <unfinished ...>
300 openat(AT_FDCWD, "/etc/hosts", O_RDONLY|O_CLOEXEC) = 3
301 <... execve resumed>) = 0
302 execve("/usr/local/bin/nslookup", ["nslookup", "example.com"], 0x55d0 /* 30 vars */) = -1 ENOENT (No such file or directory)
303 execveat(AT_FDCWD, "/usr/bin/dig", ["dig"], 0x55d0 /* 30 vars */, 0) = 0
304 execveat(5, "", ["made"], 0x55d0 /* 30 vars */, AT_EMPTY_PATH) = 0
`);
    assert.deepEqual(read, [
      run('/usr/local/bin/node'),
      open('/etc/hosts'),
      run('/usr/bin/obfs4proxy'),
      // A program tried and not found still counts as run.
      run('/usr/local/bin/nslookup'),
      run('/usr/bin/dig'),
      run(''),
    ]);
    // The record begins with the scenario's own start, which is not a
    // program it ran. A record that begins otherwise is rejected.
    const rest = withoutItsStart(read, '/usr/local/bin/node');
    assert.ok(rest !== undefined);
    assert.equal(rest.length, 5);
    assert.equal(withoutItsStart(read, '/usr/bin/node'), undefined);
    assert.equal(withoutItsStart(rest, '/usr/local/bin/node'), undefined);
    assert.equal(withoutItsStart([], '/usr/local/bin/node'), undefined);
    const relays = new Set<string>();
    assert.equal(leaks(rest, relays, none).length, 4);
    const transport: Allowed = { transport: true, programs: ['/usr/bin/obfs4proxy'] };
    assert.equal(leaks(rest, relays, transport).length, 3);
    // Allowing a transport does not allow running any other program.
    assert.equal(leaks(rest, relays, { transport: true }).length, 4);
  });

  it('lets a transport be reached where it listens and nowhere else on loopback', () => {
    const read = calls(`
301 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC|SOCK_NONBLOCK, IPPROTO_IP) = 3
301 bind(3, {sa_family=AF_INET, sin_port=htons(0), sin_addr=inet_addr("127.0.0.1")}, 16) = 0
301 listen(3, 4096) = 0
301 getsockname(3, {sa_family=AF_INET, sin_port=htons(40123), sin_addr=inet_addr("127.0.0.1")}, [112 => 16]) = 0
300 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC, IPPROTO_TCP) = 9
300 connect(9, {sa_family=AF_INET, sin_port=htons(40123), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS (Operation now in progress)
301 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC|SOCK_NONBLOCK, IPPROTO_IP) = 7
301 connect(7, {sa_family=AF_INET, sin_port=htons(6000), sin_addr=inet_addr("198.18.0.20")}, 16) = -1 EINPROGRESS (Operation now in progress)
`);
    const bridge = '198.18.0.20:6000';
    const relays = new Set([bridge]);
    const transport: Allowed = { transport: true };
    assert.ok(read.some((call) => call.kind === 'named' && call.address === '127.0.0.1:40123'));
    assert.deepEqual(leaks(read, relays, transport), []);
    // The same connection fails without a transport, as does one to a
    // loopback port that no socket of the run was given, or to the proxy that
    // the proxy settings name.
    assert.equal(leaks(read, relays, none).length, 2);
    assert.equal(leaks([connect('127.0.0.1:8118')], relays, transport).length, 1);
    const bait = '127.0.0.1:9';
    for (const followed of [
      [connect(bait)],
      [{ kind: 'named', address: bait }, connect(bait)],
      [{ kind: 'connectDatagram', to: bait }],
    ] satisfies Call[][]) {
      assert.equal(leaks(followed, relays, transport).length, 1, JSON.stringify(followed));
    }
    const named: Allowed = { connections: [bait], datagrams: [bait] };
    assert.equal(leaks([connect(bait)], relays, named).length, 1);
  });
});

describe('what a run leaves', () => {
  it('is only what its scenario keeps', () => {
    assert.deepEqual(leftBehind([], none), []);
    const kept: Allowed = { kept: ['proof'], left: ['hosts'] };
    const state = [
      'cache/proof/',
      'cache/proof/tor-state',
      'cache/proof/onion-keys',
      'cache/proof.private-6aaef07c/',
      'cache/proof.private-6aaef07c/tor-state',
      'hosts',
    ];
    assert.deepEqual(leftBehind(state, kept), []);
    // In a scenario that keeps nothing, each of these is a trace.
    assert.equal(leftBehind(state, none).length, 6);
    for (const trace of [
      // A folder of the Tor client's own, a working folder, a file next to
      // the state, another application's state, and an in-memory folder.
      '.local/',
      '.local/share/tor/state/guards.json',
      'tmp/3f9a11c2/',
      'tmp/3f9a11c2/work/cache/dir.sqlite3',
      'cache/proof/.tor-state-41',
      'cache/proof/tor-state/',
      'cache/proof/guards.json',
      'cache/other/tor-state',
      'cache/proof-client/',
      'cache/proof.private-/tor-state',
      'cache/proof.private-net/tor-state',
      'cache/proof.privately/tor-state',
      'cache/proof.private-6aaef07c/guards.json',
      '/dev/shm/3f9a11c2',
      'hosts.bak',
    ]) {
      assert.equal(leftBehind([trace], kept).length, 1, trace);
    }
  });
});

describe('the relays', () => {
  it("are read from Onionoo's answer", () => {
    const details =
      '{"relays":[{"or_addresses":["192.0.2.1:9001","[2001:db8::7]:443"]},{"or_addresses":["198.51.100.2:443","not an address"]},{}]}';
    assert.deepEqual(
      relayAddresses(details),
      new Set(['192.0.2.1:9001', '[2001:db8::7]:443', '198.51.100.2:443']),
    );
  });
});

describe('the record, read strictly', () => {
  it('marks a connection the system refused at once, and not one under way', () => {
    assert.deepEqual(
      calls(`5 connect(3, {sa_family=AF_INET, sin_port=htons(9001), sin_addr=inet_addr("198.51.100.7")}, 16) = -1 ECONNREFUSED (Connection refused)
5 connect(4, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("198.51.100.8")}, 16) = -1 EINPROGRESS (Operation now in progress)`),
      [
        { kind: 'connect', to: '198.51.100.7:9001', failed: true },
        { kind: 'connect', to: '198.51.100.8:443' },
      ],
    );
  });

  it('keeps what it cannot read: a stream that is not TCP, an open with no path, an unknown line', () => {
    const read = calls(`5 socket(AF_INET, SOCK_STREAM, IPPROTO_SCTP) = 3
5 openat(AT_FDCWD, 0x7ffd0000, O_RDONLY) = 4
5 something strace never writes
5 --- SIGCHLD {si_signo=SIGCHLD} ---`);
    assert.deepEqual(
      read.map((call) => call.kind),
      ['unread', 'unread', 'unread'],
    );
  });

  it('keeps the descriptors of a new process apart from its parent’s', () => {
    const read = calls(`5 socket(AF_INET, SOCK_STREAM, IPPROTO_TCP) = 3
5 bind(3, {sa_family=AF_INET, sin_port=htons(8000), sin_addr=inet_addr("127.0.0.1")}, 16) = 0
5 clone(child_stack=NULL, flags=CLONE_CHILD_SETTID|SIGCHLD) = 9
5 clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_THREAD, exit_signal=0}, 88) = 10
10 listen(3, 128) = 0
9 listen(3, 128) = 0`);
    assert.deepEqual(read, [
      { kind: 'bind', address: '127.0.0.1:8000' },
      // The thread shares the table, and so the bound socket.
      { kind: 'listen', address: '127.0.0.1:8000' },
      // The child has its own table, in which descriptor 3 was never bound.
      { kind: 'listen', address: null },
    ]);
  });
});

describe('the scenarios', () => {
  it('are chosen by a part of their name, and a name that matches none fails', () => {
    assert.deepEqual(
      chosen('onion').map((scenario) => scenario.name),
      ['onion', 'onion-auth'],
    );
    assert.deepEqual(chosen(undefined), SCENARIOS);
    assert.throws(() => chosen('no-such-scenario'), /no scenario's name contains/);
  });

  it('import every entry point package.json exports, in the idle one', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { exports: Record<string, unknown> };
    const idle = readFileSync(new URL('../proof/programs/idle.ts', import.meta.url), 'utf8');
    const imported = new Set(
      [...idle.matchAll(/from '(underneath(?:\/[\w/]+)?)'/g)].map(([, name]) => name),
    );
    const wanted = Object.keys(manifest.exports)
      .filter((subpath) => subpath !== './package.json')
      .map((subpath) => (subpath === '.' ? 'underneath' : `underneath${subpath.slice(1)}`));
    assert.deepEqual(
      wanted.filter((name) => !imported.has(name)),
      [],
    );
  });

  it('each have a name of their own and a program of that name', () => {
    const names = new Set(SCENARIOS.map((scenario) => scenario.name));
    assert.equal(names.size, SCENARIOS.length);
    for (const { name } of SCENARIOS) {
      assert.match(name, /^[a-z][a-z-]*$/);
      assert.ok(existsSync(new URL(`../proof/programs/${name}.ts`, import.meta.url)), name);
    }
  });
});

describe('the scenarios of the two readers', () => {
  it('are the same, with the same exceptions', () => {
    const file = join(import.meta.dirname, '../proof/scenarios.json');
    const { scenarios } = JSON.parse(readFileSync(file, 'utf8')) as {
      scenarios: {
        name: string;
        what: string;
        caught?: true;
        arguments?: string[];
        may?: { tor?: string; connections?: string[] };
        keeps?: { applications: string[] };
      }[];
    };
    assert.deepEqual(
      scenarios
        .filter((one) => one.caught !== true)
        .map((one) => ({
          name: one.name,
          what: one.what,
          options: one.arguments?.slice(0, -1),
          connections: one.may?.connections,
          kept: one.keeps?.applications,
          reaches: one.may?.tor === 'never' ? false : undefined,
        })),
      SCENARIOS.map((one) => ({
        name: one.name,
        what: one.what,
        options: one.options,
        connections: one.allowed.connections,
        kept: one.allowed.kept,
        reaches: one.reaches,
      })),
    );
  });
});
