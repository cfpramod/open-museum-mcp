/**
 * Look a key up in a table, ignoring names every object inherits.
 *
 * A plain `table[key]` returns a function for "constructor" or "toString" and an
 * object for "__proto__", so an unknown key can read as a known one. Use this for
 * any lookup whose key comes from a caller or from museum data.
 */
export function ownValue<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}
