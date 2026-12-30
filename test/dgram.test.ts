// The tests of underneath/dgram. Each scenario runs through a real session on
// loopback and through a test session, which must give the same events,
// errors and data; where it means something, it runs through node:dgram as
// well. Ports differ from run to run, so they are compared as `PORT`.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import nodeDgram from 'node:dgram';
import { getEventListeners, once } from 'node:events';
import { BlockList } from 'node:net';
import { describe, it } from 'node:test';
import { getSystemErrorMap } from 'node:util';

import dgram, { createSocket, type RemoteInfo, Socket, type SocketEventMap } from '../src/dgram.ts';
import { type ExposureEvent, isNetworkLocked, type Session } from '../src/index.ts';
import { TestSession } from '../src/testing.ts';
import { hostsFile, testSession, until } from './support.ts';

const locked = isNetworkLocked() ? 'Node’s own networking is locked' : false;

/** The part of a UDP socket the scenarios use, which `node:dgram`'s socket has too. */
type Udp = Pick<
  Socket,
  'bind' | 'send' | 'connect' | 'disconnect' | 'close' | 'address' | 'remoteAddress'
> & {
  on<K extends keyof SocketEventMap>(
    event: K,
    listener: (...args: SocketEventMap[K]) => void,
  ): unknown;
  once<K extends keyof SocketEventMap>(
    event: K,
    listener: (...args: SocketEventMap[K]) => void,
  ): unknown;
  emit(name: string | symbol, ...args: unknown[]): boolean;
};

/** Makes the sockets of one way: this package's through a session, or Node's own. */
type Make = (type: 'udp4' | 'udp6') => Udp;

/** What a scenario saw. */
interface Seen {
  events: string[];
  data?: unknown;
  error?: Record<string, unknown>;
  session?: unknown[];
}

/** Records the events a socket emits. */
function events(socket: Udp): string[] {
  const names: string[] = [];
  const emit = socket.emit.bind(socket);
  socket.emit = (name: string | symbol, ...args: unknown[]): boolean => {
    names.push(String(name));
    return emit(name, ...args);
  };
  return names;
}

/** The fields of an error that every way must give alike. */
function errorOf(error: unknown): Record<string, unknown> {
  const { name, code, errno, syscall, address, port, message, exposure } = error as Record<
    string,
    unknown
  >;
  return Object.fromEntries(
    Object.entries({ name, code, errno, syscall, address, port, message, exposure }).filter(
      ([, value]) => value !== undefined,
    ),
  );
}

/** Returns what `f` throws, as `errorOf` gives it. */
function thrown(f: () => unknown): Record<string, unknown> {
  try {
    f();
  } catch (error) {
    return errorOf(error);
  }
  throw new Error('nothing was thrown');
}

/** How a child of the test ended, with what it wrote. */
interface ChildRun {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** On macOS, the stacks of a child that did not end, from `sample`. */
  sampled: string;
}

/**
 * Returns the JavaScript stack of `child`, which runs with
 * `--inspect-port=0`: `SIGUSR1` opens its inspector, and a pause through
 * it stops even JavaScript that never yields, where a diagnostic report
 * would wait for the event loop.
 */
async function stackOf(child: ChildProcess, stderr: () => string): Promise<string> {
  child.kill('SIGUSR1');
  let url: string | undefined;
  for (let waited = 0; url === undefined && waited < 5_000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    url = /ws:\/\/\S+/.exec(stderr())?.[0];
  }
  if (url === undefined) {
    return 'no inspector';
  }
  const socket = new WebSocket(url);
  try {
    return await new Promise<string>((resolve) => {
      const timer = setTimeout(() => {
        resolve('no pause');
      }, 5_000);
      socket.addEventListener('error', () => {
        resolve('no inspector connection');
      });
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({ id: 1, method: 'Debugger.enable' }));
        socket.send(JSON.stringify({ id: 2, method: 'Debugger.pause' }));
      });
      socket.addEventListener('message', (event: { data: unknown }) => {
        const message = JSON.parse(String(event.data)) as {
          method?: string;
          params?: {
            callFrames: { functionName: string; url: string; location: { lineNumber: number } }[];
          };
        };
        if (message.method === 'Debugger.paused' && message.params !== undefined) {
          clearTimeout(timer);
          resolve(
            message.params.callFrames
              .slice(0, 40)
              .map(
                (frame) =>
                  `${frame.functionName || '<anonymous>'} ${frame.url}:${String(frame.location.lineNumber + 1)}`,
              )
              .join('\n'),
          );
        }
      });
    });
  } finally {
    socket.close();
  }
}

/**
 * Runs Node.js with `args`, which writes `bound@` to stderr once its
 * socket is bound, and kills it if it has not ended ten seconds after
 * that, or twenty seconds after it started. The test runs its children
 * at once, so the limits and what follows them fit within the file's own
 * sixty seconds. A child that does not end gives its JavaScript stack first, and
 * is sampled on macOS. The child runs without `NODE_V8_COVERAGE`, which
 * the parent's coverage sets and which only slows its start.
 */
async function runChild(args: string[]): Promise<ChildRun> {
  const env = { ...process.env };
  delete env['NODE_V8_COVERAGE'];
  const child = spawn(process.execPath, ['--inspect-port=0', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  let stdout = '';
  let stderr = '';
  let sampled = '';
  const stop = async (): Promise<void> => {
    sampled += `\nJavaScript:\n${await stackOf(child, () => stderr)}`;
    if (process.platform === 'darwin' && child.pid !== undefined) {
      // Asynchronously, so the other children's limits still fire. The
      // functions most often at the top of the stack say where the time
      // goes.
      const sample = spawn('/usr/bin/sample', [String(child.pid), '1', '-mayDie'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      });
      let text = '';
      sample.stdout.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      sample.stderr.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      await once(sample, 'close');
      const top = text.indexOf('Sort by top of stack');
      sampled += `\n${top < 0 ? '' : text.slice(top).split('\n').slice(0, 30).join('\n')}`;
    }
    child.kill('SIGKILL');
  };
  let timer = setTimeout(() => void stop(), 20_000);
  let bound = false;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
    if (!bound && stderr.includes('bound@')) {
      bound = true;
      clearTimeout(timer);
      timer = setTimeout(() => void stop(), 10_000);
    }
  });
  const [status, signal] = (await once(child, 'close')) as [number | null, string | null];
  clearTimeout(timer);
  return { status, signal, stdout, stderr, sampled };
}

/** Replaces every port number in `value` with `PORT`. */
function normal(value: unknown, ports: number[]): unknown {
  const text = JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'number' && ports.includes(item) ? 'PORT' : item,
  );
  let replaced = text;
  for (const port of ports) {
    replaced = replaced.replaceAll(`:${String(port)}`, ':PORT');
  }
  return JSON.parse(replaced) as unknown;
}

/** Binds `socket` to `address` and returns its port. */
async function bound(socket: Udp, address = '127.0.0.1'): Promise<number> {
  socket.bind(0, address);
  await once(socket as never, 'listening');
  return socket.address().port;
}

/** Waits for `socket`'s next datagram. */
async function message(socket: Udp): Promise<[Buffer, RemoteInfo]> {
  return (await once(socket as never, 'message')) as [Buffer, RemoteInfo];
}

/** Closes each socket, and waits until each has. */
async function closeAll(...sockets: Udp[]): Promise<void> {
  await Promise.all(
    sockets.map(
      (socket) =>
        new Promise<void>((resolve) => {
          socket.close(() => {
            resolve();
          });
        }),
    ),
  );
}

/** The sockets of this package, through `session`. */
function through(session: Session): Make {
  return (type) => createSocket({ type, session });
}

/** Node's own sockets. */
const nodes: Make = (type) => nodeDgram.createSocket(type) as unknown as Udp;

/** Two sockets exchange a datagram each way, and the reply is checked. */
async function exchange(make: Make, type: 'udp4' | 'udp6', loopback: string): Promise<Seen> {
  const server = make(type);
  const client = make(type);
  const serverEvents = events(server);
  const clientEvents = events(client);
  server.on('message', (msg, rinfo) => {
    server.send(Buffer.concat([Buffer.from('re: '), msg]), rinfo.port, rinfo.address);
  });
  const port = await bound(server, loopback);
  const clientPort = await bound(client, loopback);
  const sent = new Promise<number>((resolve, reject) => {
    client.send(['ping', Buffer.from(' 1')], port, loopback, (error, bytes) => {
      if (error === null) {
        resolve(bytes);
      } else {
        reject(error);
      }
    });
  });
  const [reply, rinfo] = await message(client);
  const bytes = await sent;
  await closeAll(server, client);
  return normal(
    {
      events: [...serverEvents, '|', ...clientEvents],
      data: { reply: reply.toString(), rinfo, bytes, server: { port } },
    },
    [port, clientPort],
  ) as Seen;
}

/** A socket connects, sends to its peer, disconnects, then sends by address. */
async function connected(make: Make): Promise<Seen> {
  const server = make('udp4');
  const client = make('udp4');
  const clientEvents = events(client);
  const port = await bound(server);
  const clientPort = await bound(client);
  const seen: unknown[] = [];
  const connecting = new Promise<void>((resolve) => {
    client.connect(port, '127.0.0.1', resolve);
  });
  seen.push(thrown(() => client.remoteAddress()));
  await connecting;
  seen.push(client.remoteAddress());
  seen.push(
    thrown(() => {
      client.send('x', 0, 1, port, '127.0.0.1');
    }),
  );
  seen.push(
    thrown(() => {
      client.connect(port);
    }),
  );
  client.send(Buffer.from('xconnectedx'), 1, 9);
  seen.push((await message(server))[0].toString());
  client.disconnect();
  seen.push(
    thrown(() => {
      client.disconnect();
    }),
  );
  seen.push(thrown(() => client.remoteAddress()));
  client.send('by address', port, '127.0.0.1');
  // The port it then sends from is the system's: Linux lets go of a port
  // bound as 0 when node:dgram disconnects, and macOS keeps it.
  const [msg] = await message(server);
  seen.push(msg.toString());
  await closeAll(server, client);
  return normal({ events: clientEvents, data: seen }, [port, clientPort]) as Seen;
}

/** The errors in Node's form that come of the socket's state and arguments. */
async function misuse(make: Make): Promise<Seen> {
  const socket = make('udp4');
  const seen: unknown[] = [];
  seen.push(thrown(() => socket.address()));
  seen.push(thrown(() => socket.remoteAddress()));
  seen.push(
    thrown(() => {
      socket.disconnect();
    }),
  );
  seen.push(
    thrown(() => {
      socket.send('x', 0, '127.0.0.1');
    }),
  );
  seen.push(
    thrown(() => {
      socket.send('x');
    }),
  );
  seen.push(
    thrown(() => {
      socket.send(5 as never, 1234, '127.0.0.1');
    }),
  );
  seen.push(
    thrown(() => {
      socket.send(Buffer.from('ab'), 3, 1, 1234, '127.0.0.1');
    }),
  );
  seen.push(
    thrown(() => {
      socket.send(Buffer.from('ab'), 1, 2, 1234, '127.0.0.1');
    }),
  );
  seen.push(
    thrown(() => {
      socket.connect(0);
    }),
  );
  seen.push(thrown(() => (socket as unknown as Socket).setTTL(5)));
  seen.push(thrown(() => (socket as unknown as Socket).getRecvBufferSize()));
  const port = await bound(socket);
  seen.push(thrown(() => socket.bind(0)));
  seen.push(thrown(() => (socket as unknown as Socket).setTTL(0)));
  seen.push(thrown(() => (socket as unknown as Socket).setTTL('5' as never)));
  seen.push((socket as unknown as Socket).setTTL(64));
  seen.push(
    thrown(() => {
      (socket as unknown as Socket).dropMembership('224.0.0.1');
    }),
  );
  seen.push(
    thrown(() => {
      (socket as unknown as Socket).addMembership('');
    }),
  );
  await closeAll(socket);
  seen.push(thrown(() => socket.close()));
  seen.push(
    thrown(() => {
      socket.send('x', 1, '127.0.0.1');
    }),
  );
  seen.push(thrown(() => socket.address()));
  return normal({ events: [], data: seen }, [port]) as Seen;
}

/** The first send of an unbound socket binds it, and emits `'listening'`. */
async function implicit(make: Make): Promise<Seen> {
  const server = make('udp4');
  const client = make('udp4');
  const clientEvents = events(client);
  const port = await bound(server);
  client.send('first', port, '127.0.0.1');
  const [msg, rinfo] = await message(server);
  const clientPort = client.address().port;
  await closeAll(server, client);
  return normal({ events: clientEvents, data: [msg.toString(), rinfo.port === clientPort] }, [
    port,
    clientPort,
  ]) as Seen;
}

/** Runs `scenario` through a real session and a test session, and requires the same. */
async function bothWays(
  scenario: (make: Make, session: Session) => Promise<Seen>,
  options: { refuse?: 'loopback'[] } = {},
): Promise<Seen> {
  const real = testSession(options);
  const test = new TestSession(options);
  const seen: Seen[] = [];
  // The test session first: the real one then waits for as many events.
  let expected = 0;
  for (const session of [test, real]) {
    const exposures: ExposureEvent[] = [];
    session.on('exposure', (event) => exposures.push(event));
    const result = await scenario(through(session), session);
    // The addon delivers its events from its own thread, apart from the
    // results of the calls, and on a slow machine they may come well after
    // those results; then a while longer, so that an event too many shows.
    await until(() => exposures.length >= expected, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expected = exposures.length;
    await session.close();
    const ports = [
      ...exposures.map((event) => Number(event.to.slice(event.to.lastIndexOf(':') + 1))),
    ].filter((port) => port !== 0);
    seen.push({ ...result, session: normal(exposures, ports) as unknown[] });
  }
  const [fromTest, fromReal] = seen;
  assert.ok(fromReal !== undefined);
  assert.deepEqual(fromTest, fromReal);
  return fromReal;
}

describe('underneath/dgram', () => {
  it('exchanges datagrams on IPv4 loopback, the same through both sessions', async () => {
    const seen = await bothWays((make) => exchange(make, 'udp4', '127.0.0.1'));
    assert.deepEqual(seen.events, [
      'listening',
      'message',
      'close',
      '|',
      'listening',
      'message',
      'close',
    ]);
    assert.deepEqual(seen.data, {
      reply: 're: ping 1',
      rinfo: { address: '127.0.0.1', family: 'IPv4', port: 'PORT', size: 10 },
      bytes: 6,
      server: { port: 'PORT' },
    });
    // Each bind is reported, and each host a socket sends to once.
    assert.deepEqual(seen.session, [
      { exposure: 'loopback', to: '127.0.0.1:0' },
      { exposure: 'loopback', to: '127.0.0.1:0' },
      { exposure: 'loopback', to: '127.0.0.1:PORT' },
      { exposure: 'loopback', to: '127.0.0.1:PORT' },
    ]);
  });

  it('exchanges datagrams on IPv6 loopback, the same through both sessions', async () => {
    const seen = await bothWays((make) => exchange(make, 'udp6', '::1'));
    assert.deepEqual((seen.data as { rinfo: unknown }).rinfo, {
      address: '::1',
      family: 'IPv6',
      port: 'PORT',
      size: 10,
    });
  });

  it('connects, sends to its peer alone, and disconnects', async () => {
    const seen = await bothWays(connected);
    assert.deepEqual(seen.events, ['listening', 'connect', 'close']);
    assert.deepEqual(seen.data, [
      { name: 'Error', code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED', message: 'Not connected' },
      { address: '127.0.0.1', family: 'IPv4', port: 'PORT' },
      { name: 'Error', code: 'ERR_SOCKET_DGRAM_IS_CONNECTED', message: 'Already connected' },
      { name: 'Error', code: 'ERR_SOCKET_DGRAM_IS_CONNECTED', message: 'Already connected' },
      'connected',
      { name: 'Error', code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED', message: 'Not connected' },
      { name: 'Error', code: 'ERR_SOCKET_DGRAM_NOT_CONNECTED', message: 'Not connected' },
      'by address',
    ]);
    // The socket bound again in place of the connected one is reported too.
    assert.deepEqual(seen.session, [
      { exposure: 'loopback', to: '127.0.0.1:0' },
      { exposure: 'loopback', to: '127.0.0.1:0' },
      { exposure: 'loopback', to: '127.0.0.1:PORT' },
      { exposure: 'loopback', to: '127.0.0.1:PORT' },
      { exposure: 'loopback', to: '127.0.0.1:PORT' },
    ]);
  });

  it('binds an unbound socket on its first send, to the address that reaches the destination', async () => {
    const seen = await bothWays(implicit);
    assert.deepEqual(seen.events, ['listening', 'close']);
    assert.deepEqual(seen.data, ['first', true]);
  });

  it('fails in Node’s form for misuse, the same through both sessions', async () => {
    const seen = await bothWays(misuse);
    const data = seen.data as Record<string, unknown>[];
    // A system error has the number Node.js gives its code.
    assert.equal(
      data[0]?.['errno'],
      [...getSystemErrorMap()].find(([, [name]]) => name === 'EBADF')?.[0],
    );
    assert.deepEqual(
      data.map((error) => (typeof error === 'object' ? error['code'] : error)),
      [
        'EBADF',
        'ERR_SOCKET_DGRAM_NOT_CONNECTED',
        'ERR_SOCKET_DGRAM_NOT_CONNECTED',
        'ERR_SOCKET_BAD_PORT',
        'ERR_SOCKET_BAD_PORT',
        'ERR_INVALID_ARG_TYPE',
        'ERR_BUFFER_OUT_OF_BOUNDS',
        'ERR_BUFFER_OUT_OF_BOUNDS',
        'ERR_SOCKET_BAD_PORT',
        'EBADF',
        'ERR_SOCKET_BUFFER_SIZE',
        'ERR_SOCKET_ALREADY_BOUND',
        'EINVAL',
        'ERR_INVALID_ARG_TYPE',
        64,
        'EADDRNOTAVAIL',
        'ERR_MISSING_ARGS',
        'ERR_SOCKET_DGRAM_NOT_RUNNING',
        'ERR_SOCKET_DGRAM_NOT_RUNNING',
        'ERR_SOCKET_DGRAM_NOT_RUNNING',
      ],
    );
  });

  it('calls each send’s callback once, whatever it does to the socket', async () => {
    const codeOf = (error: NodeJS.ErrnoException | null): string => error?.code ?? 'sent';
    for (const then of ['send', 'close'] as const) {
      const socket = createSocket({ type: 'udp4', session: new TestSession() });
      const codes: string[] = [];
      const settled = new Promise<void>((resolve) => {
        // The first send binds the socket, which fails; the second waits
        // on that bind. The first's callback binds it anew, or closes it.
        socket.send('a', 53, '192.0.2.1', (error) => {
          codes.push(`first ${codeOf(error)}`);
          if (then === 'close') {
            socket.close(resolve);
          } else {
            socket.send('c', 9, '127.0.0.1', (late) => {
              codes.push(`third ${late === null ? 'sent' : late.message}`);
              resolve();
            });
          }
        });
        socket.send('b', 9, '127.0.0.1', (error) => {
          codes.push(`second ${codeOf(error)}`);
        });
      });
      await settled;
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(codes, [
        'first ERR_UNDERNEATH_UNSUPPORTED',
        'second ERR_UNDERNEATH_UNSUPPORTED',
        ...(then === 'send' ? ['third sent'] : []),
      ]);
      if (then === 'send') {
        socket.close();
      }
    }
  });

  it('connects again from the callback of a connect that failed', async () => {
    const socket = createSocket({ type: 'udp4', session: new TestSession() });
    const codes: string[] = [];
    await new Promise<void>((resolve) => {
      const done = (error?: NodeJS.ErrnoException): void => {
        codes.push(error?.code ?? 'connected');
        if (error === undefined) {
          resolve();
          return;
        }
        socket.connect(9, '127.0.0.1', done);
        setImmediate(() => {
          assert.throws(() => {
            socket.connect(9, '127.0.0.1');
          }, /ERR_SOCKET_DGRAM_IS_CONNECTED|Already connected/);
        });
      };
      socket.connect(53, '192.0.2.1', done);
    });
    assert.deepEqual(codes, ['ERR_UNDERNEATH_UNSUPPORTED', 'connected']);
    socket.close();
  });

  // The emulated runs cannot start a child: its node is a foreign binary.
  it(
    'goes on after an exception in the application’s callback or listener',
    {
      skip: locked || (process.env['UNDERNEATH_TEST_NO_CHILDREN'] === '1' && 'no child processes'),
    },
    () => {
      // In a process of its own, which outlives its uncaught exceptions.
      const program = `
      import { createSocket } from ${JSON.stringify(new URL('../src/dgram.ts', import.meta.url).href)};
      import { TestSession } from ${JSON.stringify(new URL('../src/testing.ts', import.meta.url).href)};
      process.on('uncaughtException', (error) => console.log('uncaught', error.message));
      const session = new TestSession();
      const fail = (name) => () => { throw new Error(name); };
      const bound = createSocket({ type: 'udp4', session });
      bound.bind(0, '127.0.0.1', fail('listening'));
      bound.send('a', 9, '127.0.0.1', (error) => {
        console.log('sent', error);
        bound.close(() => console.log('closed'));
      });
      const unbound = createSocket({ type: 'udp4', session });
      unbound.send('a', 53, '192.0.2.1', fail('send'));
      setTimeout(() => {
        unbound.send('b', 9, '127.0.0.1', (error) => {
          console.log('sent after', error);
          unbound.close(() => console.log('closed after'));
        });
      }, 100);
    `;
      const run = spawnSync(process.execPath, ['--input-type=module', '--eval', program], {
        encoding: 'utf8',
        timeout: 20_000,
      });
      assert.deepEqual(
        run.stdout.trim().split('\n').sort(),
        [
          'closed',
          'closed after',
          'sent after null',
          'sent null',
          'uncaught listening',
          'uncaught send',
        ],
        run.stderr,
      );
    },
  );

  it('refuses block lists, rather than drop them without a word', () => {
    for (const name of ['sendBlockList', 'receiveBlockList']) {
      assert.throws(() => createSocket({ type: 'udp4', [name]: new BlockList() } as never), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    }
  });

  it('fails to bind or send where the session refuses loopback', async () => {
    const seen = await bothWays(
      async (make) => {
        const socket = make('udp4');
        socket.bind(0, '127.0.0.1');
        const [bindError] = (await once(socket as never, 'error')) as [Error];
        const other = make('udp6');
        const sendError = await new Promise<Error | null>((resolve) => {
          other.send('x', 9, '::1', resolve);
        });
        const connectError = await new Promise<Error | undefined>((resolve) => {
          make('udp4').connect(9, '127.0.0.1', resolve as () => void);
        });
        await closeAll(socket, other);
        return { events: [], data: [bindError, sendError, connectError].map(errorOf) };
      },
      { refuse: ['loopback'] },
    );
    assert.deepEqual(seen.data, [
      {
        name: 'Error',
        code: 'ERR_UNDERNEATH_REFUSED',
        syscall: 'bind',
        address: '127.0.0.1',
        port: 0,
        message: 'refused a direct connection to this machine, to 127.0.0.1:0',
        exposure: 'loopback',
      },
      {
        name: 'Error',
        code: 'ERR_UNDERNEATH_REFUSED',
        syscall: 'send',
        address: '::1',
        port: 9,
        message: 'refused a direct connection to this machine, to [::1]:9',
        exposure: 'loopback',
      },
      {
        name: 'Error',
        code: 'ERR_UNDERNEATH_REFUSED',
        syscall: 'connect',
        address: '127.0.0.1',
        port: 9,
        message: 'refused a direct connection to this machine, to 127.0.0.1:9',
        exposure: 'loopback',
      },
    ]);
    assert.deepEqual(seen.session, []);
  });

  it('never sends to a public address, a group, the broadcast address or an unknown name', async () => {
    const seen = await bothWays(async (make) => {
      const socket = make('udp4');
      await bound(socket);
      const errors: Record<string, unknown>[] = [];
      for (const address of ['192.0.2.1', '224.0.0.251', '255.255.255.255', 'example.com', '::1']) {
        const error = await new Promise<Error | null>((resolve) => {
          socket.send('x', 5353, address, resolve);
        });
        errors.push(errorOf(error));
      }
      errors.push(
        thrown(() => {
          (socket as unknown as Socket).setBroadcast(true);
        }),
      );
      errors.push(
        thrown(() => {
          (socket as unknown as Socket).addMembership('224.0.0.251');
        }),
      );
      errors.push(
        thrown(() => {
          (socket as unknown as Socket).addSourceSpecificMembership('10.0.0.1', '232.1.1.1');
        }),
      );
      await closeAll(socket);
      return { events: [], data: errors };
    });
    assert.deepEqual(
      (seen.data as Record<string, unknown>[]).map(({ code, message }) => [code, message]),
      [
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'a datagram to 192.0.2.1:5353, as Tor carries none, cannot be done through Tor',
        ],
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'a datagram to 224.0.0.251:5353, a multicast group, which reaches every machine in it, cannot be done through Tor',
        ],
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'a datagram to 255.255.255.255:5353, the broadcast address, which reaches every machine on a network, cannot be done through Tor',
        ],
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'a datagram to example.com:5353, as Tor carries none, cannot be done through Tor',
        ],
        ['EINVAL', 'send EINVAL ::1:5353'],
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'broadcast, which reaches every machine on a network, cannot be done through Tor',
        ],
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'joining the multicast group 224.0.0.251, which reaches every machine in it, cannot be done through Tor',
        ],
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'joining the multicast group 232.1.1.1, which reaches every machine in it, cannot be done through Tor',
        ],
      ],
    );
  });

  it('never binds every interface or a public address', async () => {
    const seen = await bothWays(async (make) => {
      const errors: Record<string, unknown>[] = [];
      for (const [type, address] of [
        ['udp4', '0.0.0.0'],
        ['udp6', '::'],
        ['udp4', '192.0.2.1'],
      ] as const) {
        const socket = make(type);
        socket.bind(0, address);
        const [error] = (await once(socket as never, 'error')) as [Error];
        errors.push(errorOf(error));
        await closeAll(socket);
      }
      return { events: [], data: errors };
    });
    assert.deepEqual(
      (seen.data as Record<string, unknown>[]).map(({ code, message }) => [code, message]),
      [
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'a datagram socket on 0.0.0.0:0, on every interface, public ones too, outside Tor, cannot be done through Tor',
        ],
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'a datagram socket on [::]:0, on every interface, public ones too, outside Tor, cannot be done through Tor',
        ],
        [
          'ERR_UNDERNEATH_UNSUPPORTED',
          'a datagram socket on 192.0.2.1:0, a public address, outside Tor, cannot be done through Tor',
        ],
      ],
    );
  });

  it('binds the loopback address of its family by default, and localhost as it', async () => {
    const seen = await bothWays(async (make) => {
      const addresses: unknown[] = [];
      for (const [type, address] of [
        ['udp4', undefined],
        ['udp6', undefined],
        ['udp4', 'localhost'],
        ['udp6', 'localhost'],
      ] as const) {
        const socket = make(type);
        socket.bind({ port: 0, ...(address === undefined ? {} : { address }) });
        await once(socket as never, 'listening');
        const { address: at, family } = socket.address();
        addresses.push([at, family]);
        await closeAll(socket);
      }
      return { events: [], data: addresses };
    });
    assert.deepEqual(seen.data, [
      ['127.0.0.1', 'IPv4'],
      ['::1', 'IPv6'],
      ['127.0.0.1', 'IPv4'],
      ['::1', 'IPv6'],
    ]);
  });

  it('closes once, with its callback, and fails what waits for a bind', async () => {
    await bothWays(async (make) => {
      const socket = make('udp4') as unknown as Socket;
      const seen = events(socket);
      socket.send('dropped', 9, '127.0.0.1', (error) => {
        seen.push(`send callback ${String((error as { code?: string } | null)?.code)}`);
      });
      assert.equal(socket.getSendQueueCount(), 1);
      assert.equal(socket.getSendQueueSize(), 7);
      await new Promise<void>((resolve) => socket.close(resolve));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(socket.getSendQueueCount(), 0);
      assert.ok(seen.includes('close'));
      assert.ok(seen.includes('send callback ERR_SOCKET_DGRAM_NOT_RUNNING'));
      await using disposed = make('udp4') as unknown as Socket;
      disposed.bind(0);
      await once(disposed, 'listening');
      return { events: [] };
    });
  });

  it('closes when its signal aborts', async () => {
    const session = new TestSession();
    const controller = new AbortController();
    const socket = createSocket({ type: 'udp4', session, signal: controller.signal });
    socket.bind(0);
    await once(socket, 'listening');
    controller.abort();
    await once(socket, 'close');
    assert.throws(() => socket.address(), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' });
    await session.close();
  });

  it('lets go of its signal once closed', async () => {
    const session = new TestSession();
    const controller = new AbortController();
    const before = getEventListeners(controller.signal, 'abort').length;
    for (let i = 0; i < 5; i += 1) {
      const socket = createSocket({ type: 'udp4', session, signal: controller.signal });
      socket.close();
      await once(socket, 'close');
    }
    assert.equal(getEventListeners(controller.signal, 'abort').length, before);
    await session.close();
  });

  it('sends what a connected socket was given before it closed', async () => {
    const seen = await bothWays(async (make) => {
      const server = make('udp4');
      server.bind(0, '127.0.0.1');
      await once(server as never, 'listening');
      const port = server.address().port;
      const client = make('udp4');
      client.connect(port, '127.0.0.1');
      await once(client as never, 'connect');
      const sent = new Promise<unknown[]>((resolve) => {
        client.send('udp', (error, bytes) => {
          resolve([error, bytes]);
        });
      });
      client.close();
      const [msg] = await message(server);
      const result = await sent;
      await closeAll(server);
      return { events: [], data: [msg.toString(), ...result] };
    });
    assert.deepEqual(seen.data, ['udp', null, 3]);
  });

  it('loosens what cannot mean what it means in Node.js', async () => {
    const session = new TestSession();
    const socket = createSocket({ type: 'udp4', session, recvBufferSize: 4096, reuseAddr: true });
    await bound(socket);
    assert.equal(socket.setMulticastTTL(8), 8);
    assert.throws(() => socket.setMulticastTTL(256), { code: 'EINVAL' });
    assert.equal(socket.setMulticastLoopback(false), false);
    assert.doesNotThrow(() => {
      socket.setMulticastInterface('127.0.0.1');
      socket.setBroadcast(false);
    });
    assert.equal(socket.getRecvBufferSize(), 4096);
    assert.equal(socket.getSendBufferSize(), 0);
    socket.setSendBufferSize(8192);
    assert.equal(socket.getSendBufferSize(), 8192);
    assert.throws(
      () => {
        socket.setRecvBufferSize(-1);
      },
      { code: 'ERR_SOCKET_BAD_BUFFER_SIZE' },
    );
    assert.throws(
      () => {
        socket.dropSourceSpecificMembership('10.0.0.1', '232.1.1.1');
      },
      {
        code: 'EADDRNOTAVAIL',
      },
    );
    assert.equal(socket.ref(), socket);
    assert.equal(socket.unref(), socket);
    await closeAll(socket);
    await session.close();
  });

  it('reaches a socket of the session on the local network, and looks names up with its lookup', async () => {
    const session = new TestSession({ lookups: { 'printer.lan': ['192.168.1.20'] } });
    const exposures: ExposureEvent[] = [];
    session.on('exposure', (event) => exposures.push(event));
    const printer = createSocket({ type: 'udp4', session });
    printer.bind(9100, '192.168.1.20');
    await once(printer, 'listening');
    const client = createSocket({
      type: 'udp4',
      session,
      lookup: (hostname, options, callback) => {
        assert.deepEqual(options, { family: 4 });
        callback(null, hostname === 'printer' ? '192.168.1.20' : '', 4);
      },
    });
    client.send('page', 9100, 'printer');
    const [msg] = await message(printer);
    assert.equal(msg.toString(), 'page');
    const byName = createSocket({ type: 'udp4', session });
    byName.send('again', 9100, 'printer.lan');
    assert.equal((await message(printer))[0].toString(), 'again');
    await closeAll(printer, client, byName);
    assert.deepEqual(exposures, [
      { exposure: 'localNetwork', to: '192.168.1.20:9100' },
      { exposure: 'localNetwork', to: '192.168.1.20:9100' },
      { exposure: 'localNetwork', to: '192.168.1.20:9100' },
    ]);
    await session.close();
  });

  it('looks a destination up once for the bind and the send', async () => {
    const session = new TestSession();
    const printer = createSocket({ type: 'udp4', session });
    printer.bind(9100, '192.168.1.20');
    await once(printer, 'listening');
    let calls = 0;
    const client = createSocket({
      type: 'udp4',
      session,
      lookup: (_hostname, _options, callback) => {
        calls += 1;
        callback(null, '192.168.1.20', 4);
      },
    });
    client.send('once', 9100, 'printer');
    await message(printer);
    assert.equal(calls, 1);
    await closeAll(printer, client);
    await session.close();
  });

  it('fails a send that waited on a bind that failed, rather than drop it', async () => {
    const session = new TestSession();
    const socket = createSocket({ type: 'udp4', session });
    const results = await Promise.all(
      ['192.0.2.1', '127.0.0.1'].map(
        (address) =>
          new Promise<string>((resolve) => {
            socket.send('x', 9, address, (error: NodeJS.ErrnoException | null) => {
              resolve(error?.code ?? 'sent');
            });
          }),
      ),
    );
    assert.equal(results[0], 'ERR_UNDERNEATH_UNSUPPORTED');
    assert.equal(results[1], 'ERR_UNDERNEATH_UNSUPPORTED');
    assert.equal(socket.getSendQueueCount(), 0);
    await closeAll(socket);
    await session.close();
  });

  // The child imports the modules by URL, since a Windows path such as
  // C:\\… is no module specifier. Under QEMU's user mode, which the emulated
  // targets run in, a child process cannot start, and the test is skipped.
  it(
    'keeps the process running while bound, unless unreferenced',
    {
      skip: locked || (process.env['UNDERNEATH_TEST_NO_CHILDREN'] === '1' && 'no child processes'),
      timeout: 55_000,
    },
    async () => {
      const dgramPath = new URL('../src/dgram.ts', import.meta.url).href;
      const indexPath = new URL('../src/index.ts', import.meta.url).href;
      const testingPath = new URL('../src/testing.ts', import.meta.url).href;
      const cases = ['real', 'test'].flatMap((kind) =>
        [true, false].map((referenced) => {
          // Each stage is written to stderr at once, which survives the
          // child being killed, so a child that does not end says how far
          // it came. The package is imported after the first stage.
          const script = `
          import { writeSync } from 'node:fs';
          const began = performance.now();
          const stage = (name) => writeSync(2, name + '@' + Math.round(performance.now() - began) + ' ');
          stage('started');
          const { createSocket } = await import(${JSON.stringify(dgramPath)});
          stage('dgram');
          const { Session } = await import(${JSON.stringify(indexPath)});
          stage('index');
          const { TestSession } = await import(${JSON.stringify(testingPath)});
          stage('imported');
          const session = ${
            kind === 'test'
              ? 'new TestSession()'
              : `new Session({ name: 'underneath-node-test-ref-' + process.pid, persist: false, hostsFile: ${JSON.stringify(hostsFile)} })`
          };
          process.on('exit', () => stage('exit'));
          const socket = createSocket({ type: 'udp4', session });
          stage('created');
          socket.bind(0, '127.0.0.1', () => {
            stage('bound');
            ${referenced ? '' : 'socket.unref();'}
            setTimeout(() => {
              console.log('alive');
              socket.close(() => stage('socket-closed'));
              void session.close().then(() => stage('session-closed'));
            }, 300).unref();
          });
        `;
          return { kind, referenced, script };
        }),
      );
      // At once, so one limit covers them all.
      const children = await Promise.all(
        cases.map(({ script }) =>
          runChild([
            ...process.execArgv.filter((flag) => !flag.startsWith('--test')),
            '--input-type=module',
            '-e',
            script,
          ]),
        ),
      );
      for (const [index, { kind, referenced }] of cases.entries()) {
        const child = children[index];
        assert.ok(child !== undefined);
        assert.equal(
          child.status,
          0,
          `${kind}, referenced: ${String(referenced)}: status ${String(child.status)}, ` +
            `signal ${String(child.signal)}, stdout ${JSON.stringify(child.stdout)}, ` +
            `stderr ${JSON.stringify(child.stderr)}${child.sampled}`,
        );
        assert.equal(
          child.stdout.trim(),
          referenced ? 'alive' : '',
          `${kind}, referenced: ${String(referenced)}`,
        );
      }
    },
  );

  it('has a default export of its members', () => {
    assert.equal(dgram.createSocket, createSocket);
    assert.equal(dgram.Socket, Socket);
    assert.throws(() => createSocket('udp5' as never), {
      code: 'ERR_SOCKET_BAD_TYPE',
      message: 'Bad socket type specified. Valid types are: udp4, udp6',
    });
  });
});

describe('underneath/dgram against node:dgram', { skip: locked }, () => {
  /** Runs `scenario` through Node's own sockets and through a real session, and requires the same. */
  async function againstNode(scenario: (make: Make) => Promise<Seen>): Promise<void> {
    const session = testSession();
    const ours = await scenario(through(session));
    await session.close();
    const theirs = await scenario(nodes);
    assert.deepEqual(ours, theirs);
  }

  it('exchanges datagrams as node:dgram does', async () => {
    await againstNode((make) => exchange(make, 'udp4', '127.0.0.1'));
    await againstNode((make) => exchange(make, 'udp6', '::1'));
  });

  it('connects and disconnects as node:dgram does', async () => {
    await againstNode(connected);
  });

  it(
    'fails in the same form as node:dgram for misuse',
    // With loopback alone, node:dgram's dropMembership finds no interface
    // for multicast and says ENODEV, where it otherwise says EADDRNOTAVAIL.
    {
      skip: process.env['UNDERNEATH_TEST_OFFLINE'] === '1' && 'node:dgram differs with no network',
    },
    async () => {
      await againstNode(misuse);
    },
  );

  it('binds on its first send as node:dgram does', async () => {
    await againstNode(implicit);
  });
});
