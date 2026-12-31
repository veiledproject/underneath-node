// Prepares the API reference's front page, and checks the built reference.
//
//     node scripts/reference.ts front   # before TypeDoc
//     node scripts/reference.ts check   # after TypeDoc
//
// underneath.dev, which serves the reference, loads nothing from another
// host. The README shows the logo from GitHub, so that npm shows it too;
// `front` writes the reference's copy of the README with the logo taken
// from the repository, which TypeDoc copies into the reference, and with
// the README's links to the guide on GitHub turned into links to the
// guide's pages in the reference; a link to the guide that has no page
// there fails the build. The README's badges, images from other hosts
// that show the package's state on GitHub and npm, are left out. `check`
// fails on anything the built reference would load from another host: an
// image, script, frame or stylesheet in its pages, and a url() in its
// stylesheets. Links to other sites are not loads, and are left alone.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const front = join(root, 'dist', 'reference', 'README.md');
const built = join(root, 'dist', 'api');
const remoteLogo =
  'https://raw.githubusercontent.com/veiledproject/underneath-node/main/assets/underneath.svg';

/** Returns every file under `dir`. */
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

/** The guide as the README links to it: at the tag of the package's version. */
const guideOnGitHub =
  /https:\/\/github\.com\/veiledproject\/underneath-node\/blob\/v\d+\.\d+\.\d+\/docs\/([^)\s#"'>]*)(#[^)\s"'>]*)?/g;

/**
 * Returns the documents of the guide that the reference has a page for:
 * `docs/README.md` and the `children` of its front matter, which TypeDoc
 * takes through `projectDocuments`. Each file name maps to its path from
 * the reference's front page, which TypeDoc turns into a link to the
 * document's page.
 */
export function guidePages(guideIndex: string): Map<string, string> {
  const pages = new Map<string, string>([['README.md', '../../docs/README.md']]);
  const matter = /^---\n([\s\S]*?)\n---/.exec(guideIndex.replaceAll('\r\n', '\n'))?.[1] ?? '';
  let inChildren = false;
  for (const line of matter.split('\n')) {
    if (/^children:\s*$/.test(line)) {
      inChildren = true;
      continue;
    }
    const child = /^\s+(.+?):\s*(\S+\.md)\s*$/.exec(line);
    if (inChildren && child?.[1] !== undefined && child[2] !== undefined) {
      pages.set(child[2], `../../docs/${child[2]}`);
    } else if (!/^\s/.test(line)) {
      inChildren = false;
    }
  }
  return pages;
}

/**
 * Rewrites the links in `readme` to the guide on GitHub into links to the
 * guide's pages in the reference. Returns the text, and each link to the
 * guide that has no page.
 */
export function localGuideLinks(
  readme: string,
  pages: Map<string, string>,
): { text: string; unmapped: string[] } {
  const unmapped: string[] = [];
  const text = readme.replaceAll(guideOnGitHub, (link, file: string, fragment?: string) => {
    const page = pages.get(file);
    if (page === undefined) {
      unmapped.push(link);
      return link;
    }
    return page + (fragment ?? '');
  });
  return { text, unmapped };
}

/** Returns what `text`, a page or a stylesheet of the reference, loads from another host. */
export function remoteLoads(text: string, stylesheet: boolean): string[] {
  const found: string[] = [];
  const remote = /^(?:https?:)?\/\//i;
  if (stylesheet) {
    for (const match of text.matchAll(/url\(\s*['"]?([^'")\s]+)/gi)) {
      if (match[1] !== undefined && remote.test(match[1])) found.push(match[1]);
    }
    for (const match of text.matchAll(/@import\s+(?:url\()?\s*['"]?([^'")\s;]+)/gi)) {
      if (match[1] !== undefined && remote.test(match[1])) found.push(match[1]);
    }
    return found;
  }
  for (const tag of text.matchAll(/<(img|script|iframe|source|video|audio|embed|link)\b[^>]*>/gi)) {
    const element = tag[0];
    const isLink = tag[1]?.toLowerCase() === 'link';
    if (
      isLink &&
      !/\brel\s*=\s*["']?[^"'>]*\b(?:stylesheet|icon|preload|modulepreload)\b/i.test(element)
    ) {
      continue;
    }
    for (const attribute of element.matchAll(
      /\b(?:src|href|srcset|poster)\s*=\s*["']([^"']+)["']/gi,
    )) {
      const value = attribute[1] ?? '';
      for (const candidate of value.split(',').map((part) => part.trim().split(/\s+/)[0] ?? '')) {
        if (remote.test(candidate)) found.push(candidate);
      }
    }
  }
  for (const match of text.matchAll(/style\s*=\s*["'][^"']*url\(\s*['"]?([^'")\s]+)/gi)) {
    if (match[1] !== undefined && remote.test(match[1])) found.push(match[1]);
  }
  return found;
}

/** Returns `markdown` without its badges: lines of linked images alone. */
export function withoutBadges(markdown: string): string {
  return markdown.replaceAll(/^(?:\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)\s*)+\n(?:\n)?/gm, '');
}

if (process.argv[1] === import.meta.filename) {
  const step = process.argv[2];
  if (step === 'front') {
    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    if (!readme.includes(remoteLogo)) {
      console.error(
        `README.md no longer shows the logo from ${remoteLogo}; update scripts/reference.ts`,
      );
      process.exit(1);
    }
    mkdirSync(join(root, 'dist', 'reference'), { recursive: true });
    const pages = guidePages(readFileSync(join(root, 'docs', 'README.md'), 'utf8'));
    const { text, unmapped } = localGuideLinks(readme, pages);
    if (unmapped.length > 0) {
      console.error(
        `README.md links to the guide where the reference has no page:\n  ${unmapped.join('\n  ')}`,
      );
      process.exit(1);
    }
    const logo = relative(join(root, 'dist', 'reference'), join(root, 'assets', 'underneath.svg'));
    writeFileSync(front, withoutBadges(text).replaceAll(remoteLogo, logo.split('\\').join('/')));
  } else if (step === 'check') {
    const problems = files(built).flatMap((file) => {
      const stylesheet = file.endsWith('.css');
      if (!stylesheet && !file.endsWith('.html')) return [];
      return remoteLoads(readFileSync(file, 'utf8'), stylesheet).map(
        (address) => `${relative(root, file)} loads ${address}`,
      );
    });
    if (problems.length > 0) {
      console.error(
        `The reference loads from another host, which underneath.dev refuses:\n  ${problems.join('\n  ')}`,
      );
      process.exit(1);
    }
    console.log('The reference loads nothing from another host.');
  } else {
    console.error('usage: node scripts/reference.ts front|check');
    process.exit(2);
  }
}
