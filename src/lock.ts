/**
 * Tells whether Node's permission model locks Node's own networking.
 *
 * @packageDocumentation
 */

// Node's audit mode, which reports what the permission model would refuse
// and refuses nothing, even beside `--permission`.
const AUDIT = /(?:^|\s)--permission-audit(?:=\S*)?(?=\s|$)/;

/**
 * Whether Node's permission model refuses Node's own network calls in this
 * process: started with `--permission` and without `--allow-net`, on
 * Node.js 25 or later, and not in audit mode.
 *
 * Under the lock, a connection Node.js would make itself fails with
 * `ERR_ACCESS_DENIED`, while this package's connections work, since they
 * never use Node's sockets. Node.js 22 and 24 have no network permission:
 * there `process.permission.has('net')` is `false` though `net` still
 * connects, so on them this is always `false`. With `--permission-audit`,
 * in the command line or in `NODE_OPTIONS`, Node.js only reports what it
 * would refuse, so this is `false` too.
 */
export function isNetworkLocked(): boolean {
  const major = Number(process.versions.node.split('.')[0]);
  const permission = (process as { permission?: { has(scope: string): boolean } }).permission;
  if (major < 25 || permission === undefined || permission.has('net')) {
    return false;
  }
  return !auditing(process.execArgv, process.env['NODE_OPTIONS']);
}

/**
 * Whether Node.js runs the permission model in audit mode, by the options
 * it was started with.
 *
 * @internal
 */
export function auditing(execArgv: readonly string[], nodeOptions: string | undefined): boolean {
  return (
    execArgv.some((flag) => AUDIT.test(flag)) ||
    (nodeOptions !== undefined && AUDIT.test(nodeOptions))
  );
}
