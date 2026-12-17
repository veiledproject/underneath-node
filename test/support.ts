// Shared by the tests: sessions that keep nothing and read the tests' own
// hosts file, so no test writes state or reaches the Tor network.

import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { Session, type SessionOptions } from '../src/index.ts';
import { createServer, type Server, type Socket } from '../src/net.ts';

/** The hosts file of the tests. */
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

/** Starts a server on a loopback port that echoes what it reads. */
export async function echoServer(session: Session): Promise<{ server: Server; port: number }> {
  const server = createServer({ session }, (socket: Socket) => {
    socket.pipe(socket);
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
export async function until(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
