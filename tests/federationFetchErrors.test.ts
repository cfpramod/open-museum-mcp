import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFederation, SearchParamsSchema, type CacheStore } from '../src/core/index.js';
import { isMissingRecord } from '../src/core/sourceStatus.js';
import { aicFetcher } from '../src/fetchers/aic.js';
import { clevelandFetcher } from '../src/fetchers/cleveland.js';
import { metFetcher } from '../src/fetchers/met.js';
import { rijksmuseumFetcher } from '../src/fetchers/rijksmuseum.js';
import { totalFailureResult } from '../src/totalFailure.js';
import type { Fetcher } from '../src/fetchers/types.js';

const emptyCache: CacheStore = {
  getObject: () => null,
  upsertObject: () => undefined,
  getQuery: () => null,
  putQuery: () => undefined,
};

// A source whose search works and whose record lookups throw what `failure` says.
function source(code: string, ids: string[], failure: (id: string) => Error | null): Fetcher {
  return {
    code,
    name: code,
    async search() {
      return ids;
    },
    async getRaw(id: string) {
      const err = failure(id);
      if (err) throw err;
      return { id };
    },
    normalize(raw: unknown) {
      const { id } = raw as { id: string };
      return { status: 'rejected' as const, rejection: { id, museumCode: code, reason: 'not open', rawSnapshot: raw } };
    },
  } as Fetcher;
}

const params = SearchParamsSchema.parse({ query: 'anvil', has_image: false });

function search(...fetchers: Fetcher[]) {
  const failures: string[] = [];
  const federation = createFederation({
    fetchers: Object.fromEntries(fetchers.map((f) => [f.code, f])),
    cache: emptyCache,
    onSourceFailure: (s) => failures.push(s.museum),
  });
  return { result: federation.search(params), facets: () => federation.facets(params), failures };
}

afterEach(() => vi.unstubAllGlobals());

describe('record lookups that fail during a search', () => {
  it('reports a source whose every lookup failed as an error, not as no results', async () => {
    const run = search(source('a', ['a:1', 'a:2'], (id) => new Error(`A get failed for ${id}: 503`)));
    const { sources, count } = await run.result;
    expect(sources).toEqual([
      expect.objectContaining({
        museum: 'a',
        status: 'error',
        error: '2 of 2 records could not be fetched: A get failed for a:1: 503',
      }),
    ]);
    expect(run.failures).toEqual(['a']);
    expect(totalFailureResult('search_artworks', sources, count)).not.toBeNull();
  });

  it('counts only the lookups that failed, and leaves the other source ok', async () => {
    const run = search(
      source('a', ['a:1', 'a:2', 'a:3'], (id) => (id === 'a:2' ? new Error('upstream 500') : null)),
      source('b', ['b:1'], () => null),
    );
    const { sources } = await run.result;
    expect(sources.map((s) => [s.museum, s.status])).toEqual([
      ['a', 'error'],
      ['b', 'ok'],
    ]);
    expect(sources[0].error).toBe('1 of 3 records could not be fetched: upstream 500');
  });

  it('says timeout when every failed lookup timed out', async () => {
    const timeout = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const { sources } = await search(source('a', ['a:1'], timeout)).result;
    expect(sources[0].status).toBe('timeout');
  });

  it('reports the failure from facets too', async () => {
    const run = search(source('a', ['a:1'], () => new Error('upstream 500')));
    expect((await run.facets()).sources[0].status).toBe('error');
  });

  it('keeps a source ok when a listed record no longer exists', async () => {
    const run = search(source('a', ['a:1', 'a:2'], (id) => new Error(`A get failed for ${id}: 404`)));
    const { sources } = await run.result;
    expect(sources[0].status).toBe('ok');
    expect(run.failures).toEqual([]);
  });

  it('does not put a credential from the upstream message on the wire', async () => {
    const run = search(source('a', ['a:1'], () => new Error('bad https://api.example/x?apikey=s3cret')));
    expect((await run.result).sources[0].error).not.toContain('s3cret');
  });
});

// The not-found test reads adapters' messages, so it is pinned to the real ones.
describe('isMissingRecord against the adapters', () => {
  const adapters: [Fetcher, string][] = [
    [metFetcher, 'met:1'],
    [clevelandFetcher, 'cleveland:1'],
    [aicFetcher, 'aic:1'],
    [rijksmuseumFetcher, 'rijksmuseum:200100988'],
  ];

  it.each(adapters)('%o', async (fetcher, id) => {
    for (const [status, missing] of [[404, true], [410, true], [403, false]] as const) {
      vi.stubGlobal('fetch', async () => new Response('', { status }));
      const err = await fetcher.getRaw(id).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isMissingRecord(err)).toBe(missing);
    }
  });

  it('reads the Paris Musées wording and ignores a status quoted elsewhere', () => {
    expect(isMissingRecord(new Error('Paris Musées get failed for parismusees:1: not found'))).toBe(true);
    expect(isMissingRecord(new Error('AIC search failed: 404'))).toBe(false);
    expect(isMissingRecord(new Error('upstream 404'))).toBe(false);
  });
});
