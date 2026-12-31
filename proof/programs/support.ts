// What the proof's programs share. Each program uses the package as an
// application would, and prints that it passed as its last line, which the
// proof looks for.

import { once } from 'node:events';

import type { Session } from 'underneath';
import net, { type Socket } from 'underneath/net';

/** Fails with `what` once `ms` milliseconds have passed without `promise` settling. */
export async function within<T>(ms: number, what: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what}: nothing after ${String(ms / 1000)} seconds`));
    }, ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `attempt` up to six times, with fresh circuits in between, because
 * one exit relay may fail, or be refused by a server, where another
 * succeeds. Each attempt has two minutes, and is given another of `PAGES`.
 */
export async function retried<T>(
  session: Session,
  what: string,
  attempt: (page: string) => Promise<T>,
): Promise<T> {
  let last: unknown;
  for (let tries = 0; tries < 6; tries += 1) {
    try {
      return await within(120_000, what, attempt(PAGES[tries % PAGES.length] ?? PAGES[0]));
    } catch (error) {
      last = error;
      console.error(`${what}: ${String(error)}`);
    }
    session.networkChanged();
  }
  throw new Error(`${what} failed six times`, { cause: last });
}

/**
 * The pages the programs fetch over https, one for each attempt in turn.
 * A server may refuse some exit relays, so each attempt asks another.
 */
const PAGES = [
  'https://check.torproject.org/api/ip',
  'https://www.torproject.org/',
  'https://example.com/',
] as const;

/**
 * The headers of a request whose connection is not kept for the next one,
 * which would otherwise reuse it, and the exit relay it goes by.
 */
export const ONCE = { connection: 'close' };

/**
 * Returns `status`, a server's answer, unless it is one that refuses the
 * exit relay the request came from, 403 or 429. That fails the attempt, so
 * that `retried` asks again on another circuit.
 */
export function taken(status: number | undefined): number | undefined {
  if (status === 403 || status === 429) {
    throw new Error(`the server refused this exit relay with ${String(status)}`);
  }
  return status;
}

/** Sends `HEAD /` to `host` on a connected socket, and returns the start of the answer. */
export async function head(socket: Socket, host: string): Promise<string> {
  socket.write(`HEAD / HTTP/1.0\r\nHost: ${host}\r\n\r\n`);
  let answer = '';
  for await (const chunk of socket) {
    answer += String(chunk);
    if (answer.length >= 'HTTP/'.length) {
      break;
    }
  }
  socket.destroy();
  return answer;
}

/** Waits for `socket` to connect, or fails with its error. */
export async function connected(socket: Socket): Promise<Socket> {
  await once(socket, 'connect');
  return socket;
}

/** Says that the program `name` passed, the line the proof looks for. */
export function passed(name: string): void {
  console.log(`proof: ${name} passed`);
}

/**
 * Sends `ping` to port 80 of the onion address `address` from `session`,
 * and returns the first four bytes of the answer. The address is reachable
 * once its descriptor is published, which can take a minute or more: tries
 * eight times, each for ninety seconds, ten seconds apart.
 */
export async function reachedOnion(session: Session, address: string): Promise<string> {
  let last: unknown;
  for (let tries = 0; tries < 8; tries += 1) {
    const socket = net.connect({ host: address, port: 80, session });
    try {
      return await within(
        90_000,
        address,
        (async () => {
          await connected(socket);
          console.error(`${address}: connected`);
          socket.write('ping');
          let answer = '';
          for await (const chunk of socket) {
            answer += String(chunk);
            if (answer.length >= 4) {
              break;
            }
          }
          return answer;
        })(),
      );
    } catch (error) {
      last = error;
      console.error(`${address}: ${String(error)}`);
    } finally {
      socket.destroy();
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error(`${address} not reached`, { cause: last });
}
