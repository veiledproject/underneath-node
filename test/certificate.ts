// A self-signed certificate for `localhost` and 127.0.0.1, made when the
// tests start, so that no private key is kept in the repository. Node.js
// makes keys but not certificates, so the X.509 structure is encoded here,
// in DER, by hand: the few types a certificate needs.

import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

function length(size: number): Buffer {
  if (size < 0x80) {
    return Buffer.from([size]);
  }
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest >>= 8) {
    bytes.unshift(rest & 0xff);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...items: Buffer[]): Buffer => tlv(0x30, ...items);
const set = (...items: Buffer[]): Buffer => tlv(0x31, ...items);
const utf8 = (text: string): Buffer => tlv(0x0c, Buffer.from(text));
// UTCTime, which RFC 5280 asks for up to 2049.
const time = (date: Date): Buffer =>
  tlv(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));

function oid(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const groups: number[] = [];
    for (let value = arc; ; value = Math.floor(value / 128)) {
      groups.unshift((value % 128) | (groups.length > 0 ? 0x80 : 0));
      if (value < 128) {
        break;
      }
    }
    bytes.push(...groups);
  }
  return tlv(0x06, Buffer.from(bytes));
}

/** A key and certificate in PEM, for a TLS server of the tests. */
export interface Credentials {
  key: string;
  cert: string;
}

/** A key and certificate that can sign others. */
export interface Authority extends Credentials {
  /** The authority's subject, in DER, which each certificate it signs names as its issuer. */
  name: Buffer;
}

/** Returns a DNS name's or an IP address's entry in a subjectAltName. */
function altName(host: string): Buffer {
  const ipv4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  return ipv4 === null
    ? tlv(0x82, Buffer.from(host))
    : tlv(0x87, Buffer.from(ipv4.slice(1).map(Number)));
}

/**
 * Makes a certificate for `hosts`, valid for a day: signed by `issuer`, or
 * self-signed without one; an authority that can sign others if `ca`.
 */
function certificate(hosts: readonly string[], issuer?: Authority, ca = false): Authority {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdsaWithSha256 = sequence(oid('1.2.840.10045.4.3.2'));
  const name = sequence(set(sequence(oid('2.5.4.3'), utf8(hosts[0] ?? 'test'))));
  const now = Date.now();
  const serial = randomBytes(16);
  // Positive, and with no leading zero byte, which DER forbids.
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40;
  const extensions = ca
    ? // basicConstraints, critical, with cA true.
      sequence(
        oid('2.5.29.19'),
        tlv(0x01, Buffer.from([0xff])),
        tlv(0x04, sequence(tlv(0x01, Buffer.from([0xff])))),
      )
    : sequence(oid('2.5.29.17'), tlv(0x04, sequence(...hosts.map(altName))));
  const tbs = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    ecdsaWithSha256,
    issuer?.name ?? name,
    sequence(time(new Date(now - 60_000)), time(new Date(now + 86_400_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, sequence(extensions)),
  );
  const signer = issuer === undefined ? privateKey : issuer.key;
  const signature = sign('sha256', tbs, signer);
  const der = sequence(
    tbs,
    ecdsaWithSha256,
    tlv(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );
  // Lines of 64 characters, with no empty line when the last is full.
  const body = (der.toString('base64').match(/.{1,64}/g) ?? []).join('\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`,
    name,
  };
}

/** Makes a self-signed certificate for `localhost` and 127.0.0.1, valid for a day. */
export function selfSigned(): Credentials {
  const { key, cert } = certificate(['localhost', '127.0.0.1']);
  return { key, cert };
}

/** Makes an authority that signs certificates for any name, valid for a day. */
export function authority(): Authority {
  return certificate(['Underneath test authority'], undefined, true);
}

/** Makes a certificate for `host`, signed by `issuer`, valid for a day. */
export function issue(issuer: Authority, host: string): Credentials {
  const { key, cert } = certificate([host], issuer);
  return { key, cert };
}
