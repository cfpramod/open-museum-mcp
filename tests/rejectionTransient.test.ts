import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFederation, SearchParamsSchema } from '../src/core/index.js';
import { Cache } from '../src/db.js';
import { rijksmuseumFetcher } from '../src/fetchers/rijksmuseum.js';
import { wikimediaFetcher } from '../src/fetchers/wikimedia.js';
import { europeanaFetcher } from '../src/fetchers/europeana.js';
import { smkFetcher } from '../src/fetchers/smk.js';
import { createYcbaFetcher } from '../src/fetchers/ycba.js';
import { parseYcbaLidoPage } from '../scripts/ycba-lido.js';
import type { Fetcher } from '../src/fetchers/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const responses = JSON.parse(
  readFileSync(join(here, 'fixtures', 'rijksmuseum-attributed-dodo.json'), 'utf-8'),
).responses as Record<string, unknown>;
const DODO = 'rijksmuseum:200489255';
const INFO = 'https://iiif.micr.io/docNe/info.json';

let dir: string;
let cache: Cache;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omm-transient-'));
  cache = new Cache({ path: join(dir, 'cache.db') });
});
afterEach(() => {
  cache.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Serves the dodo, answering the image-size request with `failures` in turn first. */
function stubRijks(failures: (() => Response)[], info: unknown = responses[INFO]) {
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === INFO) {
      const failure = failures.shift();
      if (failure) return failure();
      return new Response(JSON.stringify(info), { status: 200 });
    }
    return Object.hasOwn(responses, url)
      ? new Response(JSON.stringify(responses[url]), { status: 200 })
      : new Response('not found', { status: 404 });
  });
}

/** The real adapter behind a fixed ID search, over the real SQLite cache. */
function searchDodo() {
  const federation = createFederation({
    fetchers: { rijksmuseum: { ...rijksmuseumFetcher, search: async () => [DODO] } },
    cache,
  });
  return federation.search(SearchParamsSchema.parse({ query: 'dodo' }));
}

describe('a failed image-size request at the Rijksmuseum is not a rejection', () => {
  const status = (code: number) => () => new Response('', { status: code });
  const failures: [string, () => Response][] = [
    ['429', status(429)],
    ['503', status(503)],
    ['403', status(403)],
    ['an unreadable body', () => new Response('<html>', { status: 200 })],
    ['a body with no size', () => new Response('{}', { status: 200 })],
    [
      'a timeout',
      () => {
        throw new DOMException('timed out', 'TimeoutError');
      },
    ],
  ];

  it.each(failures)('finds the work on the next search after %s', async (_name, failure) => {
    stubRijks([failure]);
    expect((await searchDodo()).count).toBe(0);
    expect(cache.getRejection(DODO)).toBeNull();
    expect((await searchDodo()).count).toBe(1);
  });

  it.each([404, 410])('remembers the rejection when the image is gone (%i)', async (code) => {
    stubRijks([status(code)]);
    await searchDodo();
    expect(cache.getRejection(DODO)).toContain('below the print floor');
  });

  it('remembers the rejection of an image really below the print floor', async () => {
    stubRijks([], { ...(responses[INFO] as object), width: 800, height: 600 });
    await searchDodo();
    expect(cache.getRejection(DODO)).toContain('800x600');
  });
});

describe('an error inside a successful response is not a rejection', () => {
  const cases: [string, Fetcher, string, unknown][] = [
    ['Commons', wikimediaFetcher, 'wikimedia:1', { error: { code: 'maxlag', info: 'Waiting for a database server' } }],
    ['Europeana', europeanaFetcher, 'europeana:1/a', { success: false, error: 'Internal server error' }],
    ['SMK', smkFetcher, 'smk:KMS1', { message: 'temporarily unavailable' }],
  ];

  it.each(cases)('%s throws', async (_name, fetcher, id, body) => {
    vi.stubEnv('EUROPEANA_API_KEY', 'test-key');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 200 }));
    await expect(fetcher.getRaw(id)).rejects.toThrow(/get failed/);
  });
});

describe('an error inside a successful search response is not "no results"', () => {
  const cases: [string, Fetcher, unknown][] = [
    ['wikimedia', wikimediaFetcher, { error: { code: 'cirrussearch-too-busy-error', info: 'Search is busy' } }],
    ['europeana', europeanaFetcher, { success: false, error: 'Internal server error' }],
    ['smk', smkFetcher, { message: 'temporarily unavailable' }],
  ];

  it.each(cases)('%s reports the failure and is asked again', async (museum, fetcher, body) => {
    vi.stubEnv('EUROPEANA_API_KEY', 'test-key');
    let requests = 0;
    vi.stubGlobal('fetch', async () => {
      requests++;
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const federation = createFederation({ fetchers: { [museum]: fetcher }, cache });
    const params = SearchParamsSchema.parse({ query: 'dodo' });
    for (let call = 1; call <= 2; call++) {
      const result = await federation.search(params);
      expect(result.sources).toMatchObject([{ museum, status: 'error' }]);
      expect(requests).toBe(call);
    }
  });
});

describe('a failed manifest request at YCBA is not a rejection', () => {
  const records = parseYcbaLidoPage(readFileSync(join(here, 'fixtures', 'ycba-lido-listrecords.xml'), 'utf-8'));
  const manifest = readFileSync(join(here, 'fixtures', 'ycba-manifest-5007.json'), 'utf-8');
  const ID = 'ycba:5007';

  /** Serves the manifest, answering the first `times` requests with `failure`. */
  function searchStubbs(failure: () => Response, times: number) {
    let remaining = times;
    vi.stubGlobal('fetch', async () => (remaining-- > 0 ? failure() : new Response(manifest, { status: 200 })));
    const ycba = createYcbaFetcher(() => ({ meta: {}, objects: records }));
    return () =>
      createFederation({ fetchers: { ycba: { ...ycba, search: async () => [ID] } }, cache }).search(
        SearchParamsSchema.parse({ query: 'horse' }),
      );
  }

  const status = (code: number) => () => new Response('', { status: code });
  // The count is every attempt one search makes: retried statuses get three.
  const failures: [string, () => Response, number][] = [
    ['429', status(429), 3],
    ['503', status(503), 3],
    ['403', status(403), 1],
    ['a bot challenge (202, no JSON)', () => new Response('<html>', { status: 202 }), 3],
    ['a 200 that is not a manifest', () => new Response('{"error":"unavailable"}', { status: 200 }), 1],
    [
      'a timeout',
      () => {
        throw new DOMException('timed out', 'TimeoutError');
      },
      3,
    ],
  ];

  it.each(failures)('finds the work on the next search after %s', async (_name, failure, times) => {
    const search = searchStubbs(failure, times);
    expect((await search()).count).toBe(0);
    expect(cache.getRejection(ID)).toBeNull();
    expect((await search()).count).toBe(1);
  });

  it.each([404, 410])('remembers the rejection when the manifest is withdrawn (%i)', async (code) => {
    await searchStubbs(status(code), 1)();
    expect(cache.getRejection(ID)).not.toBeNull();
  });
});

describe('a remembered rejection belongs to the engine version that made it', () => {
  it('is forgotten by another version over the same cache', async () => {
    const path = join(dir, 'shared.db');
    const before = new Cache({ path });
    before.putRejection('met:1', 'not open');
    before.close();

    vi.resetModules();
    vi.doMock('../src/version.js', () => ({ VERSION: '999.0.0' }));
    const { Cache: Upgraded } = await import('../src/db.js');
    const after = new Upgraded({ path });
    expect(after.getRejection('met:1')).toBeNull();
    after.close();
    vi.doUnmock('../src/version.js');
  });

  it('opens a cache whose rejections table predates the version column', () => {
    const path = join(dir, 'old.db');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE rejections (id TEXT PRIMARY KEY, reason TEXT NOT NULL, cached_at TEXT NOT NULL)');
    db.close();

    const upgraded = new Cache({ path });
    upgraded.putRejection('met:1', 'not open');
    expect(upgraded.getRejection('met:1')).toBe('not open');
    upgraded.close();
  });
});
