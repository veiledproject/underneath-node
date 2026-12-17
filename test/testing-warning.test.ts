import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { TestSession } from '../src/testing.ts';

describe('a test session in production', () => {
  it('warns once, with UNDERNEATH_TEST_SESSION, when NODE_ENV is production', async () => {
    const warnings: Error[] = [];
    const listener = (warning: Error): void => {
      if ((warning as Error & { code?: string }).code === 'UNDERNEATH_TEST_SESSION') {
        warnings.push(warning);
      }
    };
    process.on('warning', listener);
    const before = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      await new TestSession().close();
      await new TestSession().close();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      if (before === undefined) {
        delete process.env['NODE_ENV'];
      } else {
        process.env['NODE_ENV'] = before;
      }
      process.off('warning', listener);
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]?.message ?? '', /NODE_ENV is production/);
  });
});
