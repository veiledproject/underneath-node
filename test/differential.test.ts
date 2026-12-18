// The differential tests: each scenario runs through a real session against
// servers on loopback, through a test session, and where it means something
// through Node's own modules, and every way must give the same events,
// errors and data.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import nodeHttp from 'node:http';
import nodeNet from 'node:net';
import { describe, it } from 'node:test';

import { promises as dns } from '../src/dns.ts';
import { createServer as createHttpServer, get } from '../src/http.ts';
import { fetch, isNetworkLocked, type Session } from '../src/index.ts';
import { connect, createServer, type Socket } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import { testSession, until } from './support.ts';

const locked = isNetworkLocked() ? 'Node’s own networking is locked' : false;

/** What a scenario saw, with ports replaced so that every way compares. */
interface Seen {
  events: string[];
  data?: string;
  error?: Record<string, unknown>;
  session?: unknown[];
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

/** Records the events a socket emits, with runs of `data` as one. */
function events(socket: {
  emit: (name: string | symbol, ...args: unknown[]) => boolean;
}): string[] {
  const names: string[] = [];
  const emit = socket.emit.bind(socket);
  socket.emit = (name: string | symbol, ...args: unknown[]): boolean => {
    const label = String(name);
    if (label !== 'data' || names.at(-1) !== 'data') {
      names.push(label);
    }
    return emit(name, ...args);
  };
  return names;
}

/**
 * Returns the events of a stream whose order is settled: when the writing
 * side finishes, and when data is announced as readable, depend on how the
 * far end's reply races the local end's shutdown, in a real session as in
 * Node's own sockets. Whether it finished is kept.
 */
function ordered(names: string[]): string[] {
  const settled = names.filter((name) => !['readable', 'prefinish', 'finish'].includes(name));
  return names.includes('finish') ? [...settled, '(finished)'] : settled;
}

/** The fields of an error that a way must give alike. */
function errorOf(error: unknown): Record<string, unknown> {
  const { code, errno, syscall, address, port, message, exposure, hostname, path } =
    error as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries({
      code,
      errno,
      syscall,
      address,
      port,
      message,
      exposure,
      hostname,
      path,
    }).filter(([, value]) => value !== undefined),
  );
}

/**
 * Records a session's events until `settled` is called, which waits for at
 * least `count` of them: the addon delivers its events from its own thread,
 * apart from the results of the calls, and on a slow machine they may come
 * well after those results.
 */
function sessionEvents(session: Session): (count?: number) => Promise<unknown[]> {
  const seen: unknown[] = [];
  for (const name of ['starting', 'ready', 'exposure', 'connectFailed', 'reachable']) {
    session.on(name as 'ready', (...args: unknown[]) => {
      // The port a failed connection was from is the system's choice.
      const [event] = args as ({ from?: string } | undefined)[];
      seen.push(
        event?.from === undefined
          ? [name, ...args]
          : [name, { ...event, from: event.from.replace(/:\d+$/, ':FROM') }],
      );
    });
  }
  return async (count = 0) => {
    await until(() => seen.length >= count, 10_000);
    // Then a while longer, so that an event too many shows too.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return seen;
  };
}

async function closeServer(server: { close: (callback: () => void) => unknown }): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

// Reads until the end without destroying the socket, as `for await` would
// as soon as the reading side ends: the writing side may still be about to
// emit 'finish', which the comparison must see every time.
async function readAll(socket: Socket | nodeNet.Socket): Promise<string> {
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  await once(socket, 'end');
  return Buffer.concat(chunks).toString();
}

const echo = (socket: Socket | nodeNet.Socket): void => {
  socket.pipe(socket as never);
};

/**
 * Connects through `session` to an echo server listening on it, and sends a
 * line; `count` is the number of the session's events to wait for.
 */
async function echoThrough(session: Session, count?: number): Promise<[Seen, number[]]> {
  const settled = sessionEvents(session);
  const server = createServer({ session }, echo);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const socket = connect({ host: '127.0.0.1', port, session });
  const names = events(socket);
  const closed = new Promise((resolve) => socket.once('close', resolve));
  socket.end('through');
  const data = await readAll(socket);
  await closed;
  await closeServer(server);
  const seen = { events: ordered(names), data, session: await settled(count) };
  return [normal(seen, [port, socket.localPort ?? -1]) as Seen, [port]];
}

describe('the differential tests', () => {
  it('connect and echo: the same events, data and exposures, three ways', async () => {
    // The test session first, whose events come at once: the real session
    // then waits for as many.
    await using test = new TestSession();
    const [memory] = await echoThrough(test);
    const realSession = testSession();
    const [real] = await echoThrough(realSession, memory.session?.length);
    await realSession.close();
    assert.deepEqual(memory, real);
    // A route in place of a listener gives the client the same.
    await using routed = new TestSession({ routes: { '127.0.0.1:7': echo } });
    const socket = connect({ host: '127.0.0.1', port: 7, session: routed });
    const names = events(socket);
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.end('through');
    const data = await readAll(socket);
    await closed;
    assert.deepEqual({ events: ordered(names), data }, { events: real.events, data: real.data });
  });

  it(
    'connect and echo through node:net gives the same socket events and data',
    { skip: locked },
    async () => {
      const server = nodeNet.createServer(echo);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as nodeNet.AddressInfo;
      const socket = nodeNet.connect({ host: '127.0.0.1', port });
      const names = events(socket);
      const closed = new Promise((resolve) => socket.once('close', resolve));
      socket.end('through');
      const data = await readAll(socket);
      await closed;
      await closeServer(server);
      await using test = new TestSession();
      const [memory] = await echoThrough(test);
      // Node's own socket also reports its attempts at each address.
      assert.deepEqual(
        { events: ordered(names.filter((name) => name !== 'connectionAttempt')), data },
        { events: memory.events, data: memory.data },
      );
    },
  );

  /** Connects through `session` to a port of loopback where nothing listens. */
  async function refusedThrough(session: Session, count?: number): Promise<Seen> {
    const settled = sessionEvents(session);
    const unused = createServer({ session });
    unused.listen(0, '127.0.0.1');
    await once(unused, 'listening');
    const { port } = unused.address() as { port: number };
    await closeServer(unused);
    const socket = connect({ host: '127.0.0.1', port, session });
    const names = events(socket);
    const closed = new Promise((resolve) => socket.once('close', resolve));
    const [error] = (await once(socket, 'error')) as [Error];
    await closed;
    return normal({ events: names, error: errorOf(error), session: await settled(count) }, [
      port,
    ]) as Seen;
  }

  it('a connection refused: the same error and events, three ways', async () => {
    await using test = new TestSession();
    const memory = await refusedThrough(test);
    const realSession = testSession();
    const real = await refusedThrough(realSession, memory.session?.length);
    await realSession.close();
    assert.deepEqual(memory, real);
    assert.equal(real.error?.['code'], 'ECONNREFUSED');
    if (locked === false) {
      const server = nodeNet.createServer();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as nodeNet.AddressInfo;
      await closeServer(server);
      const socket = nodeNet.connect({ host: '127.0.0.1', port });
      const names = events(socket);
      const closed = new Promise((resolve) => socket.once('close', resolve));
      const [error] = (await once(socket, 'error')) as [Error];
      await closed;
      const node = normal({ events: names, error: errorOf(error) }, [port]) as Seen;
      // Node's own socket also reports its attempts at each address.
      assert.deepEqual(
        {
          events: node.events.filter((name) => !name.startsWith('connectionAttempt')),
          error: node.error,
        },
        { events: real.events, error: real.error },
      );
    }
  });

  /** Makes a request through `session` to an HTTP server listening on it, with `http.get` and `fetch`. */
  async function httpThrough(session: Session, routes?: TestSession): Promise<unknown> {
    const handler = (req: nodeHttp.IncomingMessage, res: nodeHttp.ServerResponse): void => {
      res.setHeader('x-path', req.url ?? '');
      res.end(`hello ${req.method ?? ''}`);
    };
    const server = routes ? nodeHttp.createServer(handler) : createHttpServer({ session }, handler);
    let port = 8080;
    if (routes !== undefined) {
      routes.route(`127.0.0.1:${String(port)}`, server);
    } else {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      ({ port } = server.address() as nodeNet.AddressInfo);
    }
    const viaGet = await new Promise<unknown>((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/get', session }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString()));
        res.on('end', () => {
          resolve({ status: res.statusCode, path: res.headers['x-path'], body });
        });
      }).on('error', reject);
    });
    const response = await fetch(`http://127.0.0.1:${String(port)}/fetch`, {
      session,
      method: 'POST',
      body: 'x',
    });
    const viaFetch = {
      status: response.status,
      path: response.headers.get('x-path'),
      body: await response.text(),
    };
    server.closeAllConnections();
    if (routes === undefined) {
      await closeServer(server);
    }
    return { viaGet, viaFetch };
  }

  it('an http request and a fetch: the same responses, three ways', async () => {
    const realSession = testSession();
    const real = await httpThrough(realSession);
    await realSession.close();
    await using test = new TestSession();
    assert.deepEqual(await httpThrough(test), real);
    await using routed = new TestSession();
    assert.deepEqual(await httpThrough(routed, routed), real);
    if (locked === false) {
      const server = nodeHttp.createServer((req, res) => {
        res.setHeader('x-path', req.url ?? '');
        res.end(`hello ${req.method ?? ''}`);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as nodeNet.AddressInfo;
      const viaGet = await new Promise<unknown>((resolve, reject) => {
        nodeHttp
          .get({ host: '127.0.0.1', port, path: '/get' }, (res) => {
            let body = '';
            res.on('data', (chunk: Buffer) => (body += chunk.toString()));
            res.on('end', () => {
              resolve({ status: res.statusCode, path: res.headers['x-path'], body });
            });
          })
          .on('error', reject);
      });
      server.closeAllConnections();
      await closeServer(server);
      assert.deepEqual(viaGet, (real as { viaGet: unknown }).viaGet);
    }
  });

  /** Looks names and addresses up through `session`, recording answers and errors alike. */
  async function lookupsThrough(session: Session): Promise<unknown[]> {
    const results: unknown[] = [];
    const attempt = async (run: () => Promise<unknown>): Promise<void> => {
      try {
        results.push(await run());
      } catch (error) {
        results.push(errorOf(error));
      }
    };
    await attempt(() => dns.lookup('four.test', { session }));
    await attempt(() => dns.lookup('six.test', { session, all: true }));
    await attempt(() => dns.lookup('echo.test', { session, all: true }));
    await attempt(() => dns.lookup('echo.test', { session, family: 6 }));
    await attempt(() => dns.lookup('four.test', { session, family: 6 }));
    await attempt(() => dns.lookup('localhost', { session, all: true }));
    await attempt(() => dns.lookup('missing.test', { session }));
    await attempt(() => dns.lookup('192.0.2.7', { session }));
    await attempt(() => new dns.Resolver({ session }).reverse('10.10.10.10'));
    await attempt(() => new dns.Resolver({ session }).reverse('127.0.0.1'));
    await attempt(() => new dns.Resolver({ session }).reverse('10.200.0.1'));
    await attempt(() => new dns.Resolver({ session }).resolve4('four.test'));
    return results;
  }

  it('lookups: the lookups table answers as the hosts file does', async () => {
    const realSession = testSession();
    const real = await lookupsThrough(realSession);
    assert.equal(realSession.started, false);
    await realSession.close();
    await using test = new TestSession({
      lookups: {
        'echo.test': ['127.0.0.1', '::1'],
        'four.test': ['10.10.10.10'],
        'six.test': ['fd00::6'],
      },
    });
    assert.deepEqual(await lookupsThrough(test), real);
    assert.equal(test.started, false);
  });

  /** Gives the address book what it takes and what it refuses, recording each answer. */
  function addressBookThrough(session: Session): unknown[] {
    const onion = 'aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion';
    const many = Array.from({ length: 65 }, (_, at) => `10.0.0.${String(at)}`);
    const results: unknown[] = [];
    for (const [name, addresses] of [
      ['book.test', ['10.0.0.1']],
      [onion, ['10.0.0.1']],
      [`www.${onion}`, ['10.0.0.1']],
      ['demo.onion', ['10.0.0.1']],
      ['10.0.0.1', ['10.0.0.2']],
      ['[::1]', ['10.0.0.2']],
      ['LOCALHOST.', ['10.0.0.2']],
      ['app.localhost', ['10.0.0.2']],
      ['bad..name', ['10.0.0.1']],
      ['book.test:80', ['10.0.0.1']],
      ['a'.repeat(255), ['10.0.0.1']],
      ['bad..name', many],
    ] as const) {
      try {
        session.setHost(name, [...addresses]);
        results.push('taken');
      } catch (error) {
        results.push(errorOf(error));
      }
    }
    try {
      for (let at = 0; at < 4096; at += 1) {
        session.setHost(`name-${String(at)}.test`, ['10.0.0.1']);
      }
      results.push('taken');
    } catch (error) {
      results.push(errorOf(error));
    }
    return results;
  }

  it('the address book: the same names taken and refused, with the same errors', async () => {
    const realSession = testSession();
    const real = addressBookThrough(realSession);
    await realSession.close();
    await using test = new TestSession();
    assert.deepEqual(addressBookThrough(test), real);
    assert.equal(real[0], 'taken');
  });

  /** Connects, listens and looks up through `session`, which refuses loopback. */
  async function refusalsThrough(session: Session): Promise<unknown> {
    const settled = sessionEvents(session);
    const socket = connect({ host: '127.0.0.1', port: 9, session });
    const names = events(socket);
    const [connectError] = (await once(socket, 'error')) as [Error];
    const byName = connect({ host: 'echo.test', port: 9, session });
    const [nameError] = (await once(byName, 'error')) as [Error];
    const server = createServer({ session });
    server.listen(0, '127.0.0.1');
    const [listenError] = (await once(server, 'error')) as [Error];
    let lookupError: unknown;
    try {
      await dns.lookup('echo.test', { session });
    } catch (error) {
      lookupError = errorOf(error);
    }
    return {
      events: names,
      connect: errorOf(connectError),
      byName: errorOf(nameError),
      listen: errorOf(listenError),
      lookup: lookupError,
      session: await settled(),
    };
  }

  it('a refusal by the gate: the same errors, with the exposure, and no events', async () => {
    const realSession = testSession({ refuse: ['loopback'] });
    const real = await refusalsThrough(realSession);
    await realSession.close();
    await using test = new TestSession({
      refuse: ['loopback'],
      lookups: { 'echo.test': ['127.0.0.1', '::1'] },
    });
    assert.deepEqual(await refusalsThrough(test), real);
    assert.equal((real as { connect: { exposure: string } }).connect.exposure, 'loopback');
  });
});
