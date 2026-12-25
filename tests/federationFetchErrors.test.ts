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

  const gone = (id: string) => new Error(`A get failed for ${id}: 410`);

  it('keeps a source ok when one listed record among others no longer exists', async () => {
    const run = search(source('a', ['a:1', 'a:2', 'a:3'], (id) => (id === 'a:2' ? gone(id) : null)));
    const { sources } = await run.result;
    expect(sources[0].status).toBe('ok');
    expect(run.failures).toEqual([]);
  });

  it('keeps a source ok when its only listed record no longer exists', async () => {
    const { sources } = await search(source('a', ['a:1'], gone)).result;
    expect(sources[0].status).toBe('ok');
  });

  it('reports an error when not one of several listed records was found', async () => {
    const run = search(source('a', ['a:1', 'a:2'], gone));
    const { sources, count } = await run.result;
    expect(sources[0]).toMatchObject({
      status: 'error',
      error: 'none of the 2 listed records was found',
      records: { asked: 2, answered: 0, failed: 0 },
    });
    expect(run.failures).toEqual(['a']);
    expect(totalFailureResult('search_artworks', sources, count)).not.toBeNull();
  });

  // The other records are turned down by the rights gate, so the count is 0.
  it('is not a total failure when the source answered for other records', async () => {
    const run = search(source('a', ['a:1', 'a:2', 'a:3'], (id) => (id === 'a:2' ? new Error('upstream 503') : null)));
    const { sources, count } = await run.result;
    expect(count).toBe(0);
    expect(sources[0]).toMatchObject({ status: 'error', records: { asked: 3, answered: 2, failed: 1 } });
    expect(totalFailureResult('search_artworks', sources, count)).toBeNull();
  });

  it('is not a total failure when the medium filter removes the records that arrived', async () => {
    const accepting = {
      ...source('a', ['a:1', 'a:2'], (id) => (id === 'a:2' ? new Error('upstream 503') : null)),
      normalize: (raw: unknown) => ({
        status: 'accepted' as const,
        artwork: { id: (raw as { id: string }).id, mediumCategory: 'painting', imageUrls: {}, museum: { code: 'a' } },
      }),
    } as unknown as Fetcher;
    const federation = createFederation({ fetchers: { a: accepting }, cache: emptyCache });
    const { sources, count } = await federation.search({ ...params, medium: 'sculpture' });
    expect(count).toBe(0);
    expect(totalFailureResult('search_artworks', sources, count)).toBeNull();
  });

  it('is not a total failure when the deadline cuts off a source that had answered for some', async () => {
    const fetcher = source('a', ['a:1', 'a:2'], () => null);
    const slow: Fetcher = {
      ...fetcher,
      getRaw: (id: string) => (id === 'a:2' ? new Promise(() => undefined) : fetcher.getRaw(id)),
    };
    const federation = createFederation({ fetchers: { a: slow }, cache: emptyCache, searchDeadlineMs: 50 });
    const { sources, count } = await federation.search(params);
    expect(sources[0]).toMatchObject({ status: 'timeout', records: { asked: 2, answered: 1, failed: 0 } });
    expect(totalFailureResult('search_artworks', sources, count)).toBeNull();
  });

  it('does not put a credential from the upstream message on the wire', async () => {
    const run = search(source('a', ['a:1'], () => new Error('bad https://api.example/x?apikey=s3cret')));
    expect((await run.result).sources[0].error).not.toContain('s3cret');
  });
});

describe('a failure in our own cache', () => {
  const locked = () => {
    throw new Error('database is locked');
  };
  const accepting = {
    ...source('a', ['a:1', 'a:2'], () => null),
    normalize: (raw: unknown) => ({
      status: 'accepted' as const,
      artwork: { id: (raw as { id: string }).id, imageUrls: {}, museum: { code: 'a' } },
    }),
  } as unknown as Fetcher;

  it.each(['getObject', 'upsertObject', 'getQuery', 'putQuery', 'getRejection'] as const)(
    'loses no record and blames no museum when %s throws',
    async (method) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const cache: CacheStore = { ...emptyCache, [method]: locked };
      const federation = createFederation({ fetchers: { a: accepting }, cache });
      const { sources, count } = await federation.search(params);
      expect(count).toBe(2);
      expect(sources[0].status).toBe('ok');
      expect(log).toHaveBeenCalledWith(expect.stringContaining('database is locked'));
      log.mockRestore();
    },
  );

  it('keeps the rejection when it cannot be stored', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cache: CacheStore = { ...emptyCache, putRejection: locked };
    const federation = createFederation({ fetchers: { a: source('a', ['a:1'], () => null) }, cache });
    expect((await federation.search(params)).sources[0].status).toBe('ok');
    expect(log).toHaveBeenCalled();
    log.mockRestore();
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
