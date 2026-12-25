// session.reconnect(): the client connects to its relays anew, which fails
// a connection held open through Tor, and new connections go through.
// Closing the session then ends the connection it holds, without an error.

import { once } from 'node:events';

import { Session } from 'underneath';
import net from 'underneath/net';

import { connected, passed, retried, within } from './support.ts';

const session = new Session({ name: 'proof', persist: false });

/** A connection held open, and how it ends: the error's code, or `'end'`. */
interface Held {
  socket: net.Socket;
  ended: Promise<string>;
}

/** Opens a connection that the server keeps open after its answer. */
async function hold(): Promise<Held> {
  const socket = await connected(net.connect({ host: 'example.com', port: 80, session }));
  const answered = once(socket, 'data');
  socket.write('HEAD / HTTP/1.1\r\nHost: example.com\r\n\r\n');
  const answer = String(await answered);
  if (!answer.startsWith('HTTP/')) {
    throw new Error(`not an HTTP answer: ${JSON.stringify(answer)}`);
  }
  let how = 'end';
  socket.on('error', (error: NodeJS.ErrnoException) => {
    how = String(error.code);
  });
  const ended = new Promise<string>((resolve) => {
    socket.once('close', () => {
      resolve(how);
    });
  });
  return { socket, ended };
}

/**
 * Reconnects, and returns whether every relay was reached again. One that
 * was not is the network's failure, not the package's.
 */
async function reconnected(): Promise<boolean> {
  try {
    await within(120_000, 'session.reconnect()', session.reconnect());
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_UNDERNEATH_TOR_UNREACHABLE') {
      throw error;
    }
    console.error(`session.reconnect(): ${String(error)}`);
    return false;
  }
}

let replaced = false;
for (let tries = 0; tries < 3 && !replaced; tries += 1) {
  const { socket, ended } = await retried(session, 'a connection to hold', hold);
  replaced = await reconnected();
  if (!replaced) {
    socket.destroy();
    continue;
  }
  const how = await within(60_000, 'the failure of the connection held', ended);
  if (how !== 'ECONNRESET') {
    throw new Error(`reconnecting ended the connection held with ${how}, not ECONNRESET`);
  }
}
if (!replaced) {
  throw new Error('session.reconnect() failed three times');
}

const last = await retried(session, 'a connection after reconnecting', hold);
await session.close();
const how = await within(60_000, 'the end of the connection as the session closed', last.ended);
if (how !== 'end') {
  throw new Error(`closing the session failed its connection with ${how}`);
}
passed('reconnect');
