/**
 * cache.js — chrome.storage.local TTL wrapper
 *
 * Rated films live for the user's chosen TTL (passed in by background.js).
 * Misses and films without a Letterboxd rating yet are re-checked after a day,
 * so new releases pick up their rating and lookups aren't repeated on every visit.
 */

export const CACHE_PREFIX = "lb:mubi:v1:";
const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const UNRATED_TTL_MS       = 24 * 60 * 60 * 1000;

/** @returns {Promise<{hit: boolean, data: object|null}>} */
export async function getCached(key, ttlMs = DEFAULT_CACHE_TTL_MS) {
  const fullKey = CACHE_PREFIX + key;
  const result = await chrome.storage.local.get(fullKey);
  const entry = result[fullKey];
  if (!entry) return { hit: false, data: null };

  const ttl = entry.data?.rating != null ? ttlMs : Math.min(ttlMs, UNRATED_TTL_MS);
  if (Date.now() - entry.timestamp > ttl) {
    chrome.storage.local.remove(fullKey);
    return { hit: false, data: null };
  }
  return { hit: true, data: entry.data ?? null };
}

export async function setCached(key, data) {
  await chrome.storage.local.set({ [CACHE_PREFIX + key]: { data: data ?? null, timestamp: Date.now() } });
}

/** Removes cache entries written by older versions of the extension. */
export async function purgeLegacyCache() {
  const items = await chrome.storage.local.get(null);
  const stale = Object.keys(items).filter((k) => k.startsWith("lb:") && !k.startsWith(CACHE_PREFIX));
  if (stale.length) await chrome.storage.local.remove(stale);
}
