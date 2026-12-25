import type { Artwork } from '../types.js';

/** A value that may be returned synchronously or as a promise. */
export type Awaitable<T> = T | Promise<T>;

/**
 * The minimal cache surface the federation engine depends on. Two methods for
 * normalized objects, two for search-result ID lists, and an optional two for
 * rights-gate rejections.
 *
 * Implementations may be synchronous or asynchronous: the MCP server's
 * `node:sqlite` cache returns values directly, while an edge deployment
 * (e.g. Cloudflare KV) returns promises. The federation `await`s every call,
 * so both satisfy this interface.
 *
 * Expiry: an object's lifetime should be measured from its rights check
 * (`license.verifiedAt`), not from the last write. The engine writes a cached
 * object back when it enriches it on read (a colour backfill); such a write
 * carries the same `verifiedAt` and must not restart the object's lifetime. Keeping the surface this small is what lets
 * the same engine run on a stdio server and on a Workers runtime that cannot
 * load `node:sqlite`.
 */
export interface CacheStore {
  getObject(id: string): Awaitable<Artwork | null>;
  upsertObject(art: Artwork): Awaitable<void>;
  getQuery(cacheKey: string): Awaitable<string[] | null>;
  putQuery(cacheKey: string, ids: string[]): Awaitable<void>;
  /**
   * Why the rights gate recently turned this record down, or null. Optional:
   * without the pair, every rejected record is fetched again on each search.
   */
  getRejection?(id: string): Awaitable<string | null>;
  /**
   * Remember a rights-gate rejection. Keep it briefly (hours at most), so a
   * record whose museum opens it is picked up soon, and do not serve one written
   * by another engine version (put the version in the key), so that a corrected
   * gate applies at once.
   */
  putRejection?(id: string, reason: string): Awaitable<void>;
}
