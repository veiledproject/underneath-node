// Loaded before every test file: the default session refuses to open, so a
// test that forgets to pass its own session fails at once instead of
// starting a session that would reach the Tor network; and no real session
// may be asked to join the Tor network, which `ready()` does.
//
// Node.js 22 strips the types of TypeScript but cannot parse `await using`,
// which the tests use as applications on later lines do. There, each
// TypeScript file of the project is compiled by TypeScript as it loads, which
// turns `await using` into what Node.js 22 runs; the package itself is built
// that way too, so its tests run on the oldest Node.js it supports.

import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

import { binding } from '../src/binding.ts';
import { defaultSession, openWith } from '../src/session.ts';

openWith(defaultSession, () => {
  throw new Error(
    'a test used the default session, which would reach the Tor network: pass a session of its own',
  );
});

const native = binding().NativeSession as unknown as {
  prototype: { start: () => Promise<void> };
};
native.prototype.start = () =>
  Promise.reject(
    new Error('a test asked a real session to join the Tor network: tests reach no network'),
  );

if (Number(process.versions.node.split('.')[0]) < 24) {
  const { default: ts } = await import('typescript');
  registerHooks({
    load(url, context, next) {
      if (!url.startsWith('file:') || !url.endsWith('.ts') || url.includes('/node_modules/')) {
        return next(url, context);
      }
      const path = fileURLToPath(url);
      const { outputText } = ts.transpileModule(readFileSync(path, 'utf8'), {
        fileName: path,
        compilerOptions: {
          target: ts.ScriptTarget.ES2023,
          module: ts.ModuleKind.ESNext,
          verbatimModuleSyntax: true,
        },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    },
  });
}
