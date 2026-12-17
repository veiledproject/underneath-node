// Imports every module of the package and loads its addon, and connects
// nowhere: what Node.js and the package do on their own, which every
// allowance the proof makes for Node.js rests on.

import underneath, { loadNative, Session } from 'underneath';
import dgram from 'underneath/dgram';
import dns from 'underneath/dns';
import dnsPromises from 'underneath/dns/promises';
import http from 'underneath/http';
import http2 from 'underneath/http2';
import https from 'underneath/https';
import net from 'underneath/net';
import testing from 'underneath/testing';
import tls from 'underneath/tls';

import { passed } from './support.ts';

loadNative();
const session = new Session({ name: 'proof', persist: false });
for (const module of [underneath, dgram, dns, dnsPromises, http, http2, https, net, testing, tls]) {
  if (typeof module !== 'object') {
    throw new Error('a module without its default export');
  }
}
await session.close();
passed('idle');
