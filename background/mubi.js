/**
 * mubi.js — what a MUBI film is, from MUBI's public API
 *
 * MUBI cards only link to /{lang}/{country}/films/{slug}. The API the MUBI
 * site itself uses returns the film for that slug:
 *   GET https://api.mubi.com/v4/films/{slug}   (headers Client: web, Client-Country)
 *   → { title, original_title: "旅と日々| Tabi to Hibi", year, series, … }
 *
 * No cookies are sent: nothing about the user's account is involved.
 */

const META_PREFIX = "mubimeta:";
const META_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CONCURRENT = 3;

let active = 0;
const queue = [];
const inFlight = new Map();

/**
 * @param {string} slug     MUBI film slug ("perfect-days")
 * @param {string} country  two-letter country from the page URL ("in"); MUBI's
 *                          catalogue differs by country
 * @returns {Promise<{title: string, altTitles: string[], year: string|null, isSeries: boolean}|null>}
 *   null when MUBI doesn't know the slug
 */
export async function getMubiFilm(slug, country = "us") {
  if (!/^[a-z0-9-]+$/.test(String(slug))) return null;
  const key = META_PREFIX + slug;

  const stored = (await chrome.storage.local.get(key))[key];
  if (stored && Date.now() - stored.at < META_TTL_MS) return stored.meta;

  if (!inFlight.has(slug)) {
    const p = limited(() => fetchFilm(slug, country))
      .then(async (meta) => {
        await chrome.storage.local.set({ [key]: { at: Date.now(), meta } });
        return meta;
      })
      .finally(() => inFlight.delete(slug));
    inFlight.set(slug, p);
  }
  return inFlight.get(slug);
}

async function fetchFilm(slug, country) {
  const res = await fetch(`https://api.mubi.com/v4/films/${slug}`, {
    credentials: "omit",
    headers: {
      "Accept": "application/json",
      "Client": "web",
      "Client-Country": (/^[a-z]{2}$/i.test(country) ? country : "us").toUpperCase(),
    },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`MUBI API HTTP ${res.status}`);
  return parseFilm(await res.json());
}

export function parseFilm(f) {
  if (!f?.title) return null;
  const title = String(f.title).trim();
  // "旅と日々| Tabi to Hibi": several original-language names
  const altTitles = String(f.original_title ?? "")
    .split("|").map((t) => t.trim())
    .filter((t, i, all) => t && t.toLowerCase() !== title.toLowerCase() && all.indexOf(t) === i);
  return {
    title,
    altTitles,
    year: f.year ? String(f.year) : null,
    isSeries: !!(f.series || f.episode),
  };
}

function limited(fn) {
  return new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const { fn, resolve, reject } = queue.shift();
    active++;
    fn().then(resolve, reject).finally(() => { active--; pump(); });
  }
}
