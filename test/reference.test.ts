// The reference's check finds what a page or a stylesheet would load from
// another host, which underneath.dev refuses, and leaves links alone. Its
// front page links to the guide's pages in the reference, not on GitHub.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { guidePages, localGuideLinks, remoteLoads, withoutBadges } from '../scripts/reference.ts';

describe("the reference's check of remote loads", () => {
  it('finds images, scripts, stylesheets and icons from another host', () => {
    assert.deepEqual(remoteLoads('<img src="https://example.com/a.svg" alt="">', false), [
      'https://example.com/a.svg',
    ]);
    assert.equal(remoteLoads('<script src="//cdn.example.com/x.js"></script>', false).length, 1);
    assert.equal(
      remoteLoads('<link rel="stylesheet" href="https://example.com/s.css">', false).length,
      1,
    );
    assert.equal(
      remoteLoads('<link rel="icon" href="https://example.com/i.png">', false).length,
      1,
    );
    assert.equal(
      remoteLoads('<img srcset="a.png 1x, https://example.com/b.png 2x">', false).length,
      1,
    );
    assert.equal(
      remoteLoads('body { background: url("https://example.com/b.png") }', true).length,
      1,
    );
    assert.equal(remoteLoads('@import "https://example.com/s.css";', true).length, 1);
  });

  it('leaves links and what the reference holds itself alone', () => {
    assert.deepEqual(remoteLoads('<a href="https://underneath.dev/">site</a>', false), []);
    assert.deepEqual(
      remoteLoads('<link rel="canonical" href="https://underneath.dev/node/api/">', false),
      [],
    );
    assert.deepEqual(remoteLoads('<img src="media/underneath.svg" alt="">', false), []);
    assert.deepEqual(remoteLoads('a { background: url(../assets/icons.svg) }', true), []);
  });
});

describe("the reference's front page", () => {
  it('leaves out the badges, and nothing else', () => {
    const readme = [
      '# Title',
      '',
      '[![npm](https://img.shields.io/npm/v/x)](https://www.npmjs.com/package/x)',
      '[![CI](https://img.shields.io/ci.svg)](https://github.com/o/r/actions)',
      '',
      '**Website: [site](https://example.com)**',
      '',
      'See [the guide](docs/a.md).',
    ].join('\n');
    assert.equal(
      withoutBadges(readme),
      [
        '# Title',
        '',
        '**Website: [site](https://example.com)**',
        '',
        'See [the guide](docs/a.md).',
      ].join('\n'),
    );
    const real = withoutBadges(readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8'));
    assert.doesNotMatch(real, /img\.shields\.io/);
  });

  const { version } = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
  ) as { version: string };
  const guide = `https://github.com/veiledproject/underneath-node/blob/v${version}/docs/`;
  const pages = guidePages(
    readFileSync(join(import.meta.dirname, '..', 'docs', 'README.md'), 'utf8'),
  );

  it('knows every document of the guide, by its path from the front page', () => {
    assert.equal(pages.get('README.md'), '../../docs/README.md');
    assert.equal(pages.get('errors.md'), '../../docs/errors.md');
    assert.equal(pages.get('frameworks.md'), '../../docs/frameworks.md');
    assert.equal(pages.get('hardening.md'), '../../docs/hardening.md');
    assert.equal(pages.size, 12);
  });

  it('turns links to the guide on GitHub into local ones, fragments kept', () => {
    const { text, unmapped } = localGuideLinks(
      `[a](${guide}getting-started.md), [b](${guide}sessions.md#the-gate), [c](https://github.com/veiledproject/underneath-node/blob/main/CHANGELOG.md)`,
      pages,
    );
    assert.deepEqual(unmapped, []);
    assert.equal(
      text,
      '[a](../../docs/getting-started.md), [b](../../docs/sessions.md#the-gate), [c](https://github.com/veiledproject/underneath-node/blob/main/CHANGELOG.md)',
    );
  });

  it('reports a link to the guide that has no page', () => {
    const { unmapped } = localGuideLinks(`[x](${guide}no-such-page.md)`, pages);
    assert.deepEqual(unmapped, [`${guide}no-such-page.md`]);
  });

  it("maps every link to the guide in the package's README", () => {
    const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8');
    const { text, unmapped } = localGuideLinks(readme, pages);
    assert.deepEqual(unmapped, []);
    assert.ok(!text.includes(guide));
  });
});
