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

// Texts and block comments are matched first, so that a `//` inside one opens no line
// comment. Neither does an escaped slash, as in the pattern /^https?:\/\//.
const TEXT_OR_COMMENT = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\[^])*`|\/\*[^]*?\*\/|(?<!\\)\/\/.*/g;

function variableLookups(source: string): string[] {
  const code = source.replace(TEXT_OR_COMMENT, (part) => (part.startsWith('//') ? '' : part));
  // A key that is only a number or a quoted text is fixed. An empty bracket is a type, and
  // so is `typeof LIST[number]` in a type alias. Elsewhere `number` can be a variable.
  const reads = code.matchAll(
    /\b(?!(?<=\btype\s+\w+\s*=[^;\n]*\btypeof\s+)[A-Z0-9_]+\s*\[\s*number\s*\])[A-Z][A-Z0-9_]+\s*!?\s*(?:\?\.)?\s*\[(?!\s*(?:\d+|'[^']*'|"[^"]*")?\s*\])[^\]]+\](?!\s*=(?!=))/g,
  );
  return [...reads].map(([read]) => read);
}

it('recognises a lookup by a variable, and nothing else', () => {
  expect(variableLookups('const a = LICENSES[type] ?? NAMES?.[code];')).toEqual(['LICENSES[type]', 'NAMES?.[code]']);
  expect(variableLookups('if (LICENSES[type] === x) {}')).toEqual(['LICENSES[type]']);
  expect(variableLookups("LICENSES[type] = x; LICENSES['cc0']; LIST[0]; type T = (typeof LIST)[number];")).toEqual([]);
  // Any spacing, a key that only starts with text, and a type in the one place where it is a type.
  expect(variableLookups('LICENSES [type]; NAMES\n  [code]; NAMES! [code]')).toHaveLength(3);
  expect(variableLookups("LICENSES['cc' + key]; LICENSES[`cc${key}`]")).toHaveLength(2);
  expect(variableLookups('LIST[ 0]; LIST[0 ]; NAMES[ "a" ]; NAMES[\'a]b\']')).toEqual([]);
  expect(variableLookups('LIST[number]')).toEqual(['LIST[number]']);
  // A name that ends a line comment is not read by the bracket on the next line.
  expect(variableLookups('// NAMES\n[code].forEach(f); x = 1; // see NAMES\n[code].map(f)')).toEqual([]);
  expect(variableLookups("get('https://x.org', NAMES[code]); // a table\nLICENSES[type]")).toEqual(['NAMES[code]', 'LICENSES[type]']);
  expect(variableLookups('foo();// NAMES\n[code].forEach(f);')).toEqual([]);
  expect(variableLookups("get('text // text', NAMES[code]);")).toEqual(['NAMES[code]']);
  expect(variableLookups('get("it\'s // text", NAMES[code]); get(`a // ${b}`, LICENSES[type]);')).toHaveLength(2);
  expect(variableLookups("s.replace(/^https?:\\/\\//, NAMES[code]); /* it's */ LICENSES[type]; // it's NAMES[code]")).toEqual([
    'NAMES[code]',
    'LICENSES[type]',
  ]);
  // A type, unlike the kind of value a table holds.
  expect(variableLookups('type Entry = typeof LIST[number]; type E = typeof LIST [ number ];')).toEqual([]);
  expect(variableLookups('if (typeof NAMES[code] === x) {}')).toEqual(['NAMES[code]']);
  expect(variableLookups("const number = 'constructor'; typeof NAMES[number];")).toEqual(['NAMES[number]']);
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
