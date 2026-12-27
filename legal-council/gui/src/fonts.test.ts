import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const guiRoot = fileURLToPath(new URL('..', import.meta.url));
const srcRoot = join(guiRoot, 'src');
const require = createRequire(join(guiRoot, 'package.json'));

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function externalOrigins(text: string): string[] {
  const urls = text.match(/(?:https?:)?\/\/[a-z0-9.[\]:-]+/gi) ?? [];
  return urls
    .map((url) => new URL(url.startsWith('//') ? `https:${url}` : url).hostname)
    .filter((host) => !LOOPBACK.has(host));
}

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(path);
    return entry.name.endsWith('.css') ? [path] : [];
  });
}

function bundledFontFaces(): string {
  const entry = readFileSync(join(srcRoot, 'main.tsx'), 'utf8');
  const imports = [...entry.matchAll(/import\s+'(@fontsource\/[^']+\.css)'/g)].map((m) => m[1]);
  return imports.map((spec) => readFileSync(require.resolve(spec), 'utf8')).join('\n');
}

describe('fonts', () => {
  it('index.html loads nothing from a third-party origin', () => {
    const html = readFileSync(join(guiRoot, 'index.html'), 'utf8');
    expect(externalOrigins(html)).toEqual([]);
  });

  it('stylesheets load nothing from a third-party origin', () => {
    for (const file of cssFiles(srcRoot)) {
      expect(externalOrigins(readFileSync(file, 'utf8')), file).toEqual([]);
    }
  });

  it.each([
    ['Inter', '400'],
    ['Inter', '500'],
    ['Inter', '600'],
    ['Inter', '700'],
    ['Libre Baskerville', '400'],
    ['Libre Baskerville', '700'],
  ])('bundles %s %s as a local font file', (family, weight) => {
    const faces = bundledFontFaces().split('@font-face').slice(1);
    const match = faces.find(
      (face) =>
        face.includes(`font-family: '${family}'`) &&
        new RegExp(`font-weight:\\s*${weight};`).test(face) &&
        /font-style:\s*normal;/.test(face),
    );
    expect(match, `${family} ${weight}`).toBeDefined();
    expect(externalOrigins(match ?? '')).toEqual([]);
    expect(match).toMatch(/url\(\.\/files\/[^)]+\.woff2\)/);
  });
});
