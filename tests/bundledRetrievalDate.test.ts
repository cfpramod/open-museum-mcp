import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildClearancePayload } from '../src/core/clearance/manifest.js';
import { Cache } from '../src/db.js';
import { createNgaFetcher, ngaFetcher, type NgaBundle } from '../src/fetchers/nga.js';
import type { Fetcher } from '../src/fetchers/types.js';
import { createWaltersFetcher, waltersFetcher, type WaltersBundle } from '../src/fetchers/walters.js';
import type { Artwork } from '../src/types.js';

/**
 * NGA and Walters records come from a file shipped in the package, so nothing is
 * retrieved from the museum when one is read. Their clearance record must give
 * the date the file's data was read, not the time of the request.
 */
const SHIPPED = [
  { fetcher: ngaFetcher, id: 'nga:60', retrievedAt: '2026-06-25T10:08:48.000Z' },
  { fetcher: waltersFetcher, id: 'walters:90607', retrievedAt: '2026-06-23T21:20:34.000Z' },
];

async function record(fetcher: Fetcher, id: string): Promise<Artwork> {
  const result = fetcher.normalize(await fetcher.getRaw(id));
  if (result.status !== 'accepted') throw new Error(result.rejection.reason);
  return result.artwork;
}

/** A fetcher over the real shipped record `id`, in a bundle carrying `meta`. */
async function withMeta(code: string, id: string, meta: Record<string, unknown>): Promise<Fetcher> {
  if (code === 'nga') {
    const objects = [await ngaFetcher.getRaw(id)];
    return createNgaFetcher(() => ({ meta, objects }) as NgaBundle);
  }
  const objects = [await waltersFetcher.getRaw(id)];
  return createWaltersFetcher(() => ({ meta, objects }) as WaltersBundle);
}

describe.each(SHIPPED)('$fetcher.code retrieval date', ({ fetcher, id, retrievedAt }) => {
  it('is the shipped bundle’s, while verifiedAt stays the time of the check', async () => {
    const before = Date.now();
    const { license } = await record(fetcher, id);
    expect(license.retrievedAt).toBe(retrievedAt);
    expect(Date.parse(license.verifiedAt)).toBeGreaterThanOrEqual(before);
  });

  it('reaches the clearance record as determinationSource.retrievedAt', async () => {
    const artwork = await record(fetcher, id);
    const { verification } = buildClearancePayload(
      { status: 'accepted', artwork },
      { engineVersion: 'test', now: '2027-01-01T00:00:00.000Z' },
    );
    expect(verification.determinationSource.retrievedAt).toBe(retrievedAt);
    expect(verification.determinedAt).toBe(artwork.license.verifiedAt);
  });

  it.each(['2026-02-03T04:05:06Z', '2026-02-03T04:05:06.5Z', '2028-02-29T23:59:59.123456Z'])(
    'follows an injected bundle dated %s',
    async (date) => {
      const injected = await withMeta(fetcher.code, id, { retrievedAt: date });
      expect((await record(injected, id)).license.retrievedAt).toBe(date);
    },
  );

  it.each([
    undefined,
    '',
    '2026-06-25',
    'yesterday',
    '2026-13-45T00:00:00Z',
    // Date.parse reads these three as a later day.
    '2026-02-30T10:00:00Z',
    '2026-02-29T10:00:00Z',
    '2026-06-25T24:00:00Z',
    1782382128000,
  ])(
    'fails the load when the bundle’s date is %j',
    async (bad) => {
      const injected = await withMeta(fetcher.code, id, { retrievedAt: bad });
      await expect(injected.getRaw(id)).rejects.toThrow(`${fetcher.code}: the bundled index has no valid meta.retrievedAt`);
      await expect(injected.search('red', 1)).rejects.toThrow('meta.retrievedAt');
    },
  );

  it('rejects a record passed to normalize without its date', async () => {
    const { retrievedAt: _dropped, ...raw } = (await fetcher.getRaw(id)) as Record<string, unknown>;
    const result = fetcher.normalize(raw);
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') expect(result.rejection.reason).toMatch(/retrieval date/);
  });

  it('drops rows cached without the date when the cache opens, and keeps dated ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omm-undated-'));
    const path = join(dir, 'cache.db');
    try {
      const dated = await record(fetcher, id);
      const { retrievedAt: _dropped, ...undatedLicense } = dated.license;
      const undated: Artwork = { ...dated, id: `${fetcher.code}:1`, license: undatedLicense };
      const live: Artwork = { ...undated, id: 'met:1', museum: { ...dated.museum, code: 'met' } };
      const first = new Cache({ path });
      for (const a of [dated, undated, live]) first.upsertObject(a);
      first.close();

      const second = new Cache({ path });
      expect(second.getObject(dated.id)).toEqual(dated);
      expect(second.getObject(undated.id)).toBeNull();
      expect(second.getObject(live.id)).not.toBeNull();
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
