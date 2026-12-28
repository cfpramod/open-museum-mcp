import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// A plain object answers to "constructor" and other inherited names, so a table
// read by an outside key must go through ownValue (src/ownValue.ts). This finds
// reads such as `LICENSES[type]` in the source. A read by a number is safe.
const root = fileURLToPath(new URL('../src', import.meta.url));

const NUMERIC_INDEX = new Set([
  'dateParser.ts: FLAT_DYNASTY_REGEXES_LONGEST_FIRST[i]',
  'dateParser.ts: FLAT_DYNASTY_KEYS_LONGEST_FIRST[i]',
  'fetchers/helpers.ts: ORDINAL_SUFFIX[c % 10]',
  'fetchers/ycba.ts: RETRY_DELAYS_MS[attempt]',
]);

function variableLookups(source: string): string[] {
  const reads = source.matchAll(/\b[A-Z][A-Z0-9_]+(?:\?\.)?\[\s*(?!["'\d\]])[^\]]+\](?!\s*=(?!=))/g);
  return [...reads].map(([read]) => read).filter((read) => !read.endsWith('[number]'));
}

it('recognises a lookup by a variable, and nothing else', () => {
  expect(variableLookups('const a = LICENSES[type] ?? NAMES?.[code];')).toEqual(['LICENSES[type]', 'NAMES?.[code]']);
  expect(variableLookups('if (LICENSES[type] === x) {}')).toEqual(['LICENSES[type]']);
  expect(variableLookups("LICENSES[type] = x; LICENSES['cc0']; LIST[0]; type T = (typeof LIST)[number];")).toEqual([]);
});

it('reads no constant table by a variable key outside ownValue', () => {
  const found = readdirSync(root, { recursive: true, encoding: 'utf-8' })
    .filter((file) => file.endsWith('.ts'))
    .flatMap((file) => {
      const name = relative(root, join(root, file)).split(sep).join('/');
      return variableLookups(readFileSync(join(root, file), 'utf-8')).map((read) => `${name}: ${read}`);
    });
  expect(new Set(found)).toEqual(NUMERIC_INDEX);
});
