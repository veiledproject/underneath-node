// HTTP/2 frames written and read by hand, for a peer in a test that does what no
// library does: cut a message off, reset a stream in the packet of its end, or answer
// before the settings came.

import { Buffer } from 'node:buffer';

/** What a client sends before its first frame. */
export const PREFACE: Buffer = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');

/** The types of frames, by their number. */
export const TYPE = {
  DATA: 0,
  HEADERS: 1,
  PRIORITY: 2,
  RST_STREAM: 3,
  SETTINGS: 4,
  PUSH_PROMISE: 5,
  PING: 6,
  GOAWAY: 7,
  WINDOW_UPDATE: 8,
  CONTINUATION: 9,
} as const;

/** The flags of frames. `ACK` has the number of `END_STREAM`, on other types. */
export const FLAG = {
  END_STREAM: 0x1,
  ACK: 0x1,
  END_HEADERS: 0x4,
  PADDED: 0x8,
  PRIORITY: 0x20,
} as const;

/** The largest frame that a peer may send before the other allows more. */
const LARGEST = 16_384;

export interface Frame {
  type: number;
  flags: number;
  stream: number;
  payload: Buffer;
}

function numbers(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4));
  return bytes;
}

/** Returns a frame of any type, also one that breaks the rules. */
export function frame(
  type: number,
  flags = 0,
  stream = 0,
  payload: Uint8Array = Buffer.alloc(0),
): Buffer {
  const head = Buffer.alloc(9);
  head.writeUIntBE(payload.length, 0, 3);
  head.writeUInt8(type, 3);
  head.writeUInt8(flags, 4);
  head.writeUInt32BE(stream, 5);
  return Buffer.concat([head, payload]);
}

/** Returns a SETTINGS frame with these settings, by their number. */
export function settings(values: Record<number, number> = {}): Buffer {
  const each = Object.entries(values).map(([name, value]) => {
    const bytes = Buffer.alloc(6);
    bytes.writeUInt16BE(Number(name), 0);
    bytes.writeUInt32BE(value, 2);
    return bytes;
  });
  return frame(TYPE.SETTINGS, 0, 0, Buffer.concat(each));
}

/** Returns the frame that acknowledges the settings of the other side. */
export function acknowledged(): Buffer {
  return frame(TYPE.SETTINGS, FLAG.ACK);
}

/** Returns a DATA frame, which ends the stream where `end` says so. */
export function data(stream: number, text: string | Uint8Array, end = false): Buffer {
  return frame(TYPE.DATA, end ? FLAG.END_STREAM : 0, stream, Buffer.from(text));
}

/**
 * Returns a HEADERS frame with these fields, in their order: `:status` first in a response,
 * and `:method`, `:scheme`, `:authority` and `:path` in a request. Nothing is compressed,
 * and nothing enters the table of either side.
 */
export function headers(
  stream: number,
  fields: Iterable<readonly [string, string]>,
  end = false,
): Buffer {
  const block: Buffer[] = [];
  for (const [name, value] of fields) {
    // A literal field that is not indexed, with a name of its own.
    block.push(Buffer.from([0]), word(name), word(value));
  }
  return frame(
    TYPE.HEADERS,
    FLAG.END_HEADERS | (end ? FLAG.END_STREAM : 0),
    stream,
    Buffer.concat(block),
  );
}

/** A string of HPACK, without Huffman's code. */
function word(text: string): Buffer {
  const bytes = Buffer.from(text);
  const length: number[] = [];
  if (bytes.length < 127) {
    length.push(bytes.length);
  } else {
    length.push(127);
    let rest = bytes.length - 127;
    for (; rest >= 128; rest = Math.floor(rest / 128)) {
      length.push((rest % 128) + 128);
    }
    length.push(rest);
  }
  return Buffer.concat([Buffer.from(length), bytes]);
}

/** Returns the frame that ends a stream with an error, by its code. */
export function reset(stream: number, code = 0): Buffer {
  return frame(TYPE.RST_STREAM, 0, stream, numbers(code));
}

/** Returns a PING of eight bytes, or the answer to one. */
export function ping(payload: Uint8Array = Buffer.alloc(8), answer = false): Buffer {
  return frame(TYPE.PING, answer ? FLAG.ACK : 0, 0, payload);
}

/** Returns the frame that ends a connection after the stream `last`. */
export function goaway(last = 0, code = 0): Buffer {
  return frame(TYPE.GOAWAY, 0, 0, numbers(last, code));
}

/** Returns the frame that lets the other side send so many bytes more. */
export function windowUpdate(stream: number, bytes: number): Buffer {
  return frame(TYPE.WINDOW_UPDATE, 0, stream, numbers(bytes));
}

/**
 * Takes a connection's bytes apart into frames, however they were cut into packets.
 * A server gives `preface`, and the reader then fails where a client begins otherwise.
 */
export class FrameReader {
  #held: Buffer = Buffer.alloc(0);
  #preface: boolean;

  constructor(options: { preface?: boolean } = {}) {
    this.#preface = options.preface ?? false;
  }

  /** Returns the frames that are whole after these bytes. */
  read(chunk: Uint8Array): Frame[] {
    this.#held = Buffer.concat([this.#held, chunk]);
    if (this.#preface) {
      const begun = this.#held.subarray(0, PREFACE.length);
      if (!begun.equals(PREFACE.subarray(0, begun.length))) {
        throw new Error('the connection does not begin with the preface of HTTP/2');
      }
      if (begun.length < PREFACE.length) {
        return [];
      }
      this.#held = this.#held.subarray(PREFACE.length);
      this.#preface = false;
    }
    const frames: Frame[] = [];
    while (this.#held.length >= 9) {
      const length = this.#held.readUIntBE(0, 3);
      if (length > LARGEST) {
        throw new Error(`a frame of ${String(length)} bytes: are these frames of HTTP/2?`);
      }
      if (this.#held.length < 9 + length) {
        break;
      }
      frames.push({
        type: this.#held.readUInt8(3),
        flags: this.#held.readUInt8(4),
        stream: this.#held.readUInt32BE(5) & 0x7fff_ffff,
        payload: Buffer.from(this.#held.subarray(9, 9 + length)),
      });
      this.#held = this.#held.subarray(9 + length);
    }
    return frames;
  }

  /** Returns how many bytes wait for the rest of their frame. */
  get left(): number {
    return this.#held.length;
  }
}
