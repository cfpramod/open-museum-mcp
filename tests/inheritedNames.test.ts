import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cite } from '../src/cite.js';
import { clearanceForLicense, createFederation, UnknownMuseumError } from '../src/core/index.js';
import type { CacheStore } from '../src/core/index.js';
import { parseDisplayDate } from '../src/dateParser.js';
import type { Fetcher } from '../src/fetchers/types.js';
import { rijksmuseumFetcher } from '../src/fetchers/rijksmuseum.js';
import { validateLicense } from '../src/licenseGate.js';
import { ownValue } from '../src/ownValue.js';
import type { Artwork, LicenseType } from '../src/types.js';

// Every plain object answers to the names it inherits from Object.prototype, so a
// table lookup keyed by outside text finds something for "constructor". Each lookup
// must treat these names like any other unknown key.
const INHERITED = Object.getOwnPropertyNames(Object.prototype);

const noCache: CacheStore = {
  getObject: () => null,
  upsertObject: () => {},
  getQuery: () => null,
  putQuery: () => {},
};

const neverCalled: Fetcher = {
  code: 'test',
  name: 'Test',
  search: async () => {
    throw new Error('search must not be called');
  },
  getRaw: async () => {
    throw new Error('getRaw must not be called');
  },
  normalize: () => {
    throw new Error('normalize must not be called');
  },
};

const federation = () => createFederation({ fetchers: { test: neverCalled }, cache: noCache });

describe('ownValue', () => {
  it('returns own entries and nothing inherited', () => {
    const table = { met: 1 };
    expect(ownValue(table, 'met')).toBe(1);
    expect(ownValue(table, 'other')).toBeUndefined();
    for (const name of INHERITED) expect(ownValue(table, name), name).toBeUndefined();
  });
});

describe('names inherited by every object are unknown keys', () => {
  it('the rights gate rejects them, whatever the record claims', () => {
    for (const name of INHERITED) {
      const decision = validateLicense(name, { accepted: true, imageOpenAccess: true });
      expect(decision.accepted, name).toBe(false);
      expect(decision.reason, name).toContain('unknown museum');
    }
  });

  it('a license type with such a name clears nothing', () => {
    for (const name of INHERITED) {
      const c = clearanceForLicense(name as LicenseType);
      expect(c.commercialReproduction.permitted, name).toBe(false);
      expect(c.derivatives.permitted, name).toBe(false);
      expect(c.commercialReproduction.basis.rule, name).toBe('default-deny');
    }
  });

  it('search and facets report an unknown museum', async () => {
    for (const museum of INHERITED) {
      const params = { query: 'cat', museum, has_image: true, limit: 5 };
      await expect(federation().search(params), museum).rejects.toBeInstanceOf(UnknownMuseumError);
      await expect(federation().facets(params), museum).rejects.toBeInstanceOf(UnknownMuseumError);
    }
  });

  it('a record lookup and a citation answer with a reason, not a throw', async () => {
    const outcome = { ok: false, reason: 'unknown museum code: constructor' };
    expect(await federation().getArtwork('constructor:1')).toEqual(outcome);
    expect(await federation().cite('constructor:1', 'full')).toEqual(outcome);
  });

  it('the clearance manifest is a deny, not a throw', async () => {
    const envelope = await federation().clearanceManifest('constructor:1');
    const payload = JSON.parse(envelope.payload);
    expect(payload.clearance.commercialReproduction.permitted).toBe(false);
    expect(payload.clearance.commercialReproduction.basis.summary).toContain('unknown museum code');
  });

  it('a citation falls back to the general style', () => {
    const work = (code: string): Artwork => ({
      id: 'x:1',
      museum: { code, name: 'Some Museum', url: 'https://museum.example' },
      title: 'Work',
      artist: { name: 'Anon', attributionType: 'named' },
      displayDate: '1700',
      yearStart: 1700,
      yearEnd: 1700,
      medium: 'Oil on canvas',
      mediumCategory: 'painting',
      region: null,
      period: null,
      imageUrls: { full: 'https://museum.example/1.jpg' },
      imageOpenAccess: true,
      metadataOpenAccess: true,
      license: {
        type: 'CC0',
        rawValue: 'true',
        verificationSource: 'test',
        verifiedAt: '2026-01-01T00:00:00.000Z',
        confidence: 'high',
      },
      source: { apiUrl: 'https://museum.example/api/1', pageUrl: 'https://museum.example/1' },
    });
    for (const name of INHERITED) {
      for (const style of ['full', 'caption'] as const) {
        expect(cite(work(name), style), `${name} ${style}`).toBe(cite(work('elsewhere'), style));
      }
    }
  });

  it('a date does not turn into a number that is not one', () => {
    for (const word of ['constructor', '__proto__']) {
      expect(parseDisplayDate(`${word} century`), word).toEqual({ yearStart: null, yearEnd: null });
      expect(parseDisplayDate(`${word}-${word} century`), word).toEqual({ yearStart: null, yearEnd: null });
    }
  });

  it('a Rijksmuseum place with such a name has no region', () => {
    const fixture = JSON.parse(
      readFileSync(new URL('./fixtures/rijksmuseum-accepted-milkmaid.json', import.meta.url), 'utf8'),
    );
    for (const place of ['constructor', '__proto__']) {
      const result = rijksmuseumFetcher.normalize({ ...fixture, place });
      if (result.status !== 'accepted') throw new Error('expected an accepted record');
      expect(result.artwork.region, place).toBeNull();
    }
  });
});

describe('discover_random (as seen by an MCP client)', () => {
  let client: Client;
  let cacheDir: string;

  beforeAll(async () => {
    cacheDir = mkdtempSync(join(tmpdir(), 'omm-inherited-'));
    client = new Client({ name: 'inherited-names-test', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['--experimental-sqlite', '--import', 'tsx', fileURLToPath(new URL('../src/server.ts', import.meta.url))],
        env: { PATH: process.env.PATH ?? '', OMM_CACHE_PATH: join(cacheDir, 'cache.db'), NODE_NO_WARNINGS: '1' },
        stderr: 'ignore',
      }),
    );
  }, 30_000);

  afterAll(async () => {
    await client?.close();
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it('reports an unknown museum', async () => {
    for (const museum of ['constructor', '__proto__', 'toString']) {
      const result = await client.callTool({ name: 'discover_random', arguments: { museum } });
      expect(result.isError, museum).toBe(true);
      expect(JSON.stringify(result.content), museum).toContain(`unknown museum: ${museum}`);
    }
  });
});
