/**
 * Tells addresses from names, as `node:net` does.
 *
 * @packageDocumentation
 */

// These functions only parse a string: they open nothing and reach nothing,
// so taking them from Node's own module goes around nothing.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { isIP, isIPv4, isIPv6 } from 'node:net';

export { isIP, isIPv4, isIPv6 };
