import { chmodSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Artwork, Tradition } from './types.js';
import { VERSION } from './version.js';

const OBJECT_TTL_DAYS = 90;
const QUERY_TTL_DAYS = 14;
const REJECTION_TTL_MS = 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Title-cases the first letter of each whitespace/hyphen-bounded word in
// an ASCII tag. The tag set in regions.json and dynasties.json is currently
// ASCII-only; if a future tag introduces non-ASCII letters, switch to a
// Unicode-aware regex (`/u` flag + `\p{L}` property class).
function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}

export interface CacheConfig {
  path: string;
}

/**
 * Constraints for {@link Cache.getRandomObject}. All fields are AND-combined.
 * Region and period are exact matches against the normalized values stored
 * by each fetcher; museum is the registered code (`met`, `cleveland`, …);
 * notArtist is an exact-match exclusion list against the canonical
 * `artist_name` column.
 */
export interface DiscoverFilter {
  region?: string;
  period?: string;
  notArtist?: string[];
  museumCode?: string;
}

/**
 * SQLite-backed cache for normalized artworks and search-result IDs.
 *
 * TTL contract:
 *   - `objects` rows live for {@link OBJECT_TTL_DAYS} days. Artworks don't
 *     change once accessioned, so the long TTL keeps cold-cache HTTP cost low.
 *   - `rejections` rows (a record the rights gate turned down) live for one hour,
 *     and are read only by the engine version that wrote them.
 *   - `query_cache` rows live for {@link QUERY_TTL_DAYS} days. Museums add
 *     new open-access objects regularly, so queries refresh on a shorter cycle.
 *
 * Stale rows are pruned on construction (cheap bulk DELETE) so a long-lived
 * client doesn't accumulate dead rows indefinitely. Reads also treat expired
 * rows as misses; the next write overwrites the row via ON CONFLICT.
 *
 * The DB file is created with mode 0o600. Parameterized statements only —
 * no string-concatenated SQL paths.
 */
export class Cache {
  private db: DatabaseSync;

  constructor(config: CacheConfig) {
    if (!existsSync(dirname(config.path))) {
      mkdirSync(dirname(config.path), { recursive: true, mode: 0o700 });
    }
    const fileExisted = existsSync(config.path);
    this.db = new DatabaseSync(config.path);
    if (!fileExisted) {
      // Tighten file mode immediately on creation so the cache (which can
      // include rights metadata, snapshots of museum responses, etc.) isn't
      // group/world-readable under loose umasks.
      try {
        chmodSync(config.path, 0o600);
      } catch {
        // Best-effort; non-fatal on filesystems that don't support chmod.
      }
    }
    this.db.exec('PRAGMA journal_mode = WAL');
    this.init();
    this.pruneExpired();
    this.dropRetiredIds();
    this.dropUndatedBundleRows();
  }

  private init(): void {
    // `rejections` is a one-hour scratch table: one without the version column
    // is dropped rather than migrated.
    const columns = this.db.prepare('PRAGMA table_info(rejections)').all() as { name: string }[];
    if (columns.length > 0 && !columns.some((c) => c.name === 'engine_version')) {
      this.db.exec('DROP TABLE rejections');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS objects (
        id TEXT PRIMARY KEY,
        museum_code TEXT NOT NULL,
        title TEXT NOT NULL,
        artist_name TEXT,
        attribution_type TEXT NOT NULL,
        display_date TEXT,
        year_start INTEGER,
        year_end INTEGER,
        medium TEXT,
        region TEXT,
        period TEXT,
        license_type TEXT NOT NULL,
        full_record TEXT NOT NULL,
        cached_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_objects_year_start ON objects(year_start);
      CREATE INDEX IF NOT EXISTS idx_objects_year_end ON objects(year_end);
      CREATE INDEX IF NOT EXISTS idx_objects_region ON objects(region);
      CREATE INDEX IF NOT EXISTS idx_objects_period ON objects(period);
      CREATE INDEX IF NOT EXISTS idx_objects_artist ON objects(artist_name);
      CREATE INDEX IF NOT EXISTS idx_objects_museum ON objects(museum_code);

      CREATE TABLE IF NOT EXISTS query_cache (
        cache_key TEXT PRIMARY KEY,
        ids_json TEXT NOT NULL,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rejections (
        id TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        cached_at TEXT NOT NULL,
        engine_version TEXT NOT NULL
      );

      -- Forward-compat scaffold for v1.0 artist obscurity scoring across the
      -- federated corpus. Not yet populated; do not depend on these columns.
      CREATE TABLE IF NOT EXISTS artists (
        name TEXT PRIMARY KEY,
        object_count INTEGER NOT NULL DEFAULT 0,
        museum_count INTEGER NOT NULL DEFAULT 0,
        museums_json TEXT NOT NULL DEFAULT '[]'
      );
    `);
  }

  /**
   * Write a normalized record. The 90-day expiry clock (`cached_at`) bounds how old the rights check behind a
   * served record can be, so it restarts only when the write carries a NEW rights check, that is a different
   * `license.verifiedAt` (a fresh fetch through the rights gate). A write that carries the same `verifiedAt` as
   * the stored row (an enrichment such as a colour backfill on a cache hit) updates the data and leaves the
   * clock where it was. Fail safe: a stored record that is not valid JSON, or an incoming record with no
   * `verifiedAt`, vouches for nothing, so the clock restarts (`json_extract` would otherwise throw on the
   * corrupt row, and the row could never be overwritten).
   */
  upsertObject(art: Artwork): void {
    const stmt = this.db.prepare(`
      INSERT INTO objects (
        id, museum_code, title, artist_name, attribution_type,
        display_date, year_start, year_end, medium, region, period,
        license_type, full_record, cached_at
      ) VALUES (
        @id, @museum_code, @title, @artist_name, @attribution_type,
        @display_date, @year_start, @year_end, @medium, @region, @period,
        @license_type, @full_record, @cached_at
      )
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        artist_name = excluded.artist_name,
        attribution_type = excluded.attribution_type,
        display_date = excluded.display_date,
        year_start = excluded.year_start,
        year_end = excluded.year_end,
        medium = excluded.medium,
        region = excluded.region,
        period = excluded.period,
        license_type = excluded.license_type,
        full_record = excluded.full_record,
        cached_at = CASE
          WHEN json_valid(objects.full_record) THEN
            CASE
              WHEN json_extract(excluded.full_record, '$.license.verifiedAt') IS NOT NULL
               AND json_extract(objects.full_record, '$.license.verifiedAt') IS json_extract(excluded.full_record, '$.license.verifiedAt')
                THEN objects.cached_at
              ELSE excluded.cached_at
            END
          ELSE excluded.cached_at
        END
    `);

    stmt.run({
      id: art.id,
      museum_code: art.museum.code,
      title: art.title,
      artist_name: art.artist.name,
      attribution_type: art.artist.attributionType,
      display_date: art.displayDate,
      year_start: art.yearStart,
      year_end: art.yearEnd,
      medium: art.medium,
      region: art.region,
      period: art.period,
      license_type: art.license.type,
      full_record: JSON.stringify(art),
      cached_at: new Date().toISOString(),
    });
  }

  /**
   * Pick one random non-expired artwork that matches the constraints, or
   * null if nothing matches.
   *
   * The query operates over the local cache only — meaning what the user
   * has already searched and pulled. This is intentional: discover_random
   * is a forcing-function over your search history, not a federated
   * sample of every museum's catalog. Callers should seed the cache via
   * search_artworks first.
   *
   * Note on `ORDER BY RANDOM()`: SQLite scans the matching set, which is
   * fine for caches under ~100k rows. The cache here is bounded by what
   * the user actually fetches and the 90-day object TTL.
   */
  getRandomObject(filter: DiscoverFilter): Artwork | null {
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (filter.region) {
      conditions.push('region = ?');
      params.push(filter.region);
    }
    if (filter.period) {
      conditions.push('period = ?');
      params.push(filter.period);
    }
    if (filter.museumCode) {
      conditions.push('museum_code = ?');
      params.push(filter.museumCode);
    }
    if (filter.notArtist && filter.notArtist.length > 0) {
      const placeholders = filter.notArtist.map(() => '?').join(',');
      conditions.push(`artist_name NOT IN (${placeholders})`);
      params.push(...filter.notArtist);
    }
    // TTL gate: defense in depth on top of pruneExpired() at construction.
    conditions.push('cached_at > ?');
    params.push(new Date(Date.now() - OBJECT_TTL_DAYS * MS_PER_DAY).toISOString());

    const where = `WHERE ${conditions.join(' AND ')}`;
    const sql = `SELECT full_record FROM objects ${where} ORDER BY RANDOM() LIMIT 1`;
    const row = this.db.prepare(sql).get(...params) as { full_record: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.full_record) as Artwork;
    } catch {
      return null;
    }
  }

  getObject(id: string): Artwork | null {
    const row = this.db.prepare(`SELECT full_record, cached_at FROM objects WHERE id = ?`).get(id) as
      | { full_record: string; cached_at: string }
      | undefined;
    if (!row) return null;
    if (this.isExpired(row.cached_at, OBJECT_TTL_DAYS)) return null;
    try {
      return JSON.parse(row.full_record) as Artwork;
    } catch {
      // A malformed row (manual DB tinkering, OS-level corruption, schema
      // drift from a prior version) shouldn't poison the request — treat it
      // as a cache miss; the next write will overwrite the row.
      return null;
    }
  }

  putQuery(cacheKey: string, ids: string[]): void {
    this.db
      .prepare(
        `INSERT INTO query_cache (cache_key, ids_json, cached_at)
         VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET ids_json = excluded.ids_json, cached_at = excluded.cached_at`,
      )
      .run(cacheKey, JSON.stringify(ids), new Date().toISOString());
  }

  getQuery(cacheKey: string): string[] | null {
    const row = this.db.prepare(`SELECT ids_json, cached_at FROM query_cache WHERE cache_key = ?`).get(cacheKey) as
      | { ids_json: string; cached_at: string }
      | undefined;
    if (!row) return null;
    if (this.isExpired(row.cached_at, QUERY_TTL_DAYS)) return null;
    try {
      return JSON.parse(row.ids_json) as string[];
    } catch {
      return null;
    }
  }

  putRejection(id: string, reason: string): void {
    this.db
      .prepare(
        `INSERT INTO rejections (id, reason, cached_at, engine_version)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           reason = excluded.reason,
           cached_at = excluded.cached_at,
           engine_version = excluded.engine_version`,
      )
      .run(id, reason, new Date().toISOString(), VERSION);
  }

  getRejection(id: string): string | null {
    const row = this.db
      .prepare(`SELECT reason FROM rejections WHERE id = ? AND cached_at > ? AND engine_version = ?`)
      .get(id, this.rejectionsCutoff(), VERSION) as { reason: string } | undefined;
    return row?.reason ?? null;
  }

  /**
   * List the regions and periods present in non-expired cached records,
   * with per-museum coverage counts. Useful for the `list_traditions`
   * tool — callers see which traditions are well-represented before
   * searching, and where holdings are sparse.
   *
   * `label` is currently the title-cased tag; v1.0+ may swap in a curated
   * lookup (e.g. "tang" → "Tang Dynasty (618–907)") if the tag set
   * grows enough to warrant one.
   */
  listTraditions(): { regions: Tradition[]; periods: Tradition[] } {
    const cutoff = this.objectsCutoff();
    return {
      regions: this.aggregateByTag('region', cutoff),
      periods: this.aggregateByTag('period', cutoff),
    };
  }

  private objectsCutoff(): string {
    return new Date(Date.now() - OBJECT_TTL_DAYS * MS_PER_DAY).toISOString();
  }

  private queriesCutoff(): string {
    return new Date(Date.now() - QUERY_TTL_DAYS * MS_PER_DAY).toISOString();
  }

  private rejectionsCutoff(): string {
    return new Date(Date.now() - REJECTION_TTL_MS).toISOString();
  }

  // Two literal SQL strings instead of `${column}` interpolation, so the
  // README §Security claim "zero string-concatenated SQL paths" stays
  // verbatim true. The `LOWER()` case-fold is defense-in-depth: if a future
  // fetcher forgets to lowercase a tag, the variants still aggregate under
  // one entry. The `tag != ''` filter drops empty-string ghosts so they
  // can't surface as "" entries in the output.
  private aggregateByTag(column: 'region' | 'period', cutoff: string): Tradition[] {
    const sql =
      column === 'region'
        ? `SELECT LOWER(region) AS tag, museum_code, COUNT(*) AS cnt
           FROM objects
           WHERE region IS NOT NULL AND region != '' AND cached_at > ?
           GROUP BY LOWER(region), museum_code`
        : `SELECT LOWER(period) AS tag, museum_code, COUNT(*) AS cnt
           FROM objects
           WHERE period IS NOT NULL AND period != '' AND cached_at > ?
           GROUP BY LOWER(period), museum_code`;
    const rows = this.db.prepare(sql).all(cutoff) as Array<{
      tag: string;
      museum_code: string;
      cnt: number;
    }>;

    const byTag = new Map<string, Record<string, number>>();
    for (const row of rows) {
      // Object.create(null) prevents prototype pollution if a future
      // museum_code value ever collides with a built-in property name
      // (`__proto__`, `constructor`, `toString`).
      const existing = byTag.get(row.tag) ?? Object.create(null);
      existing[row.museum_code] = row.cnt;
      byTag.set(row.tag, existing);
    }

    return Array.from(byTag.entries())
      .map(([tag, coverage]) => ({ tag, label: titleCase(tag), coverage }))
      .sort((a, b) => a.tag.localeCompare(b.tag));
  }

  /**
   * Remove rows under an id form an adapter no longer issues, so a cache filled
   * by an earlier version cannot serve a record the adapter now reports as not
   * found. YCBA ids were LUX UUIDs; they are now object numbers.
   */
  private dropRetiredIds(): void {
    const uuid = 'ycba:________-____-____-____-____________';
    this.db.prepare(`DELETE FROM objects WHERE id LIKE ?`).run(uuid);
    this.db.prepare(`DELETE FROM query_cache WHERE ids_json LIKE ?`).run(`%"${uuid}"%`);
  }

  /**
   * Remove NGA and Walters rows cached before their records carried the bundled
   * data's retrieval date. Such a row would go on dating its clearance record to
   * an earlier request for up to 90 days. JSON escapes quotes inside a value, so
   * the pattern can only match the key itself.
   */
  private dropUndatedBundleRows(): void {
    this.db
      .prepare(`DELETE FROM objects WHERE museum_code IN ('nga', 'walters') AND full_record NOT LIKE '%"retrievedAt":%'`)
      .run();
  }

  pruneExpired(): { objects: number; queries: number } {
    const objects = this.db.prepare(`DELETE FROM objects WHERE cached_at < ?`).run(this.objectsCutoff());
    const queries = this.db.prepare(`DELETE FROM query_cache WHERE cached_at < ?`).run(this.queriesCutoff());
    this.db.prepare(`DELETE FROM rejections WHERE cached_at < ?`).run(this.rejectionsCutoff());
    // node:sqlite types `RunResult.changes` as `number | bigint`; cast to
    // number since our row counts never overflow 32-bit (the prune query
    // is bounded by what fits in the local cache file).
    return { objects: Number(objects.changes), queries: Number(queries.changes) };
  }

  private isExpired(isoTimestamp: string, ttlDays: number): boolean {
    const cachedAt = new Date(isoTimestamp).getTime();
    const expiresAt = cachedAt + ttlDays * MS_PER_DAY;
    return Date.now() > expiresAt;
  }

  close(): void {
    this.db.close();
  }
}
