// Shared by the tests: sessions that keep nothing and read the tests' own
// hosts file, so no test writes state or reaches the Tor network.

import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { Session, type SessionOptions } from '../src/index.ts';
import { createServer, type Server, type Socket } from '../src/net.ts';

/** The hosts file of the tests. */
/**
 * Returns how long something may take that needs `ms` milliseconds on a
 * machine's own processor: longer where ci/linux.ts says that it is emulated,
 * which slows the start of a process most.
 */
export function patiently(ms: number): number {
  return process.env['UNDERNEATH_TEST_EMULATED'] === '1' ? ms * 6 : ms;
}

export const hostsFile: string = fileURLToPath(new URL('fixtures/hosts', import.meta.url));

let made = 0;

/** Returns a session of a name no other test uses, which keeps nothing. */
export function testSession(options: SessionOptions = {}): Session {
  made += 1;
  return new Session({
    name: `underneath-node-test-${String(process.pid)}-${String(made)}`,
    persist: false,
    hostsFile,
    ...options,
  });
}

/**
 * Gives a test server's connection a listener for its errors, and returns
 * it. A client that closes once it has its answer may reset the
 * connection while the server still writes, as it may with Node's own
 * sockets; the server goes on, as a server should, rather than end the
 * process with an uncaught error. Any other error still fails the test.
 */
export function resetsAllowed<T extends NodeJS.EventEmitter>(socket: T): T {
  socket.on('error', (error: NodeJS.ErrnoException) => {
    if (!CLOSES.has(error.code ?? '')) {
      throw error;
    }
  });
  return socket;
}

/** The codes of a connection its client closed first. */
const CLOSES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

/** Starts a server on a loopback port that echoes what it reads. */
export async function echoServer(session: Session): Promise<{ server: Server; port: number }> {
  const server = createServer({ session }, (socket: Socket) => {
    resetsAllowed(socket).pipe(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the echo server has no port');
  }
  return { server, port: address.port };
}

/** Reads a socket to its end. */
export async function readAll(socket: Socket): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of socket) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString();
}

/**
 * Waits until `check` holds, for at most `ms` milliseconds: for an event the
 * addon delivers from its own thread, which may take more than one turn of
 * the event loop when the machine is busy.
 */
export async function until(check: () => boolean, ms: number = patiently(2000)): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
