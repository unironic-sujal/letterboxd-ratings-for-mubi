/**
 * letterboxd.js — Find a film on Letterboxd and read its rating
 *
 * Letterboxd puts a Cloudflare challenge in front of /tmdb/{id}, /imdb/{id}
 * and /search/: from an extension those answer 403 "Just a moment…".
 * Only film pages (letterboxd.com/film/{slug}/) are served. So:
 *
 *  1. Identify the film on TMDB (title, year and language from MUBI).
 *  2. Build the slugs Letterboxd would give it: the title slug, title-year,
 *     the original-title slug, title-(year±1).
 *  3. Fetch them in order and accept a page only when its data-tmdb-id is the
 *     same film. Without a TMDB match, a page is accepted only when its year
 *     matches MUBI's.
 *
 * A film page without an average yet (too few ratings) is returned with
 * rating: null.
 */

const TMDB_API_KEY = "15d2ea6d0dc1d476efbca3eba2b9bbfb";
// api.themoviedb.org is blocked by some ISPs (e.g. Jio in India, via DNS);
// TMDB serves the same API on api.tmdb.org, so try that first.
const TMDB_HOSTS = ["https://api.tmdb.org", "https://api.themoviedb.org"];

// Be gentle with Letterboxd: a page can ask for 40+ films at once
const MAX_CONCURRENT = 4;
let active = 0;
const queue = [];

function limited(fn) {
  return new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

function pump() {
  if (active >= MAX_CONCURRENT || !queue.length) return;
  active++;
  const { fn, resolve, reject } = queue.shift();
  fn().then(resolve, reject).finally(() => { active--; pump(); });
}

/** "Spider-Man: No Way Home" → "spider-man-no-way-home" (Letterboxd's slug style) */
export function titleToSlug(title) {
  return (title ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['’`]/g, "")
    .replace(/&/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const yearDiff = (a, b) => Math.abs(parseInt(a, 10) - parseInt(b, 10));

/**
 * @param {{title: string, year?: string|null, lang?: string|null, altTitles?: string[]}} req
 *   altTitles: other names of the film (original-language titles)
 *        lang: ISO 639-1 code of the film's language ("hi", "ta"…), if known
 * @returns {Promise<object|null>}
 */
export async function fetchLetterboxdRating({ title, year = null, lang = null, altTitles = [] }) {
  if (!title) return null;

  let tmdb = await searchTmdb(title, year, lang);
  // Retry, same year only, with the original-language titles and with the
  // main title when there is a subtitle TMDB may not have
  const main = title.split(/:\s|\s[-–]\s/)[0];
  const retries = [...altTitles, main].filter((t) => t && t !== title);
  for (const t of year ? retries : []) {
    if (tmdb) break;
    tmdb = await searchTmdb(t, year, lang, true);
  }
  const tmdbId = tmdb ? String(tmdb.id) : null;
  const filmYear = year ?? tmdb?.release_date?.slice(0, 4) ?? null;

  const candidates = slugCandidates({
    titles: [title, tmdb?.title, tmdb?.original_title, ...altTitles],
    year: filmYear,
  });

  // Year-only checks (no TMDB id to compare): an exact year wins; a page one
  // year off is kept only as a fallback
  let nearMiss = null;
  const yearCheck = (film, y) => {
    if (!y || !film.year) return false;
    const d = yearDiff(film.year, y);
    if (d === 1) nearMiss ??= film;
    return d === 0;
  };

  for (const slug of candidates) {
    const film = await fetchFilm(slug);
    if (!film) continue;

    if (tmdbId) {
      if (film.tmdbId === tmdbId) return film;
      if (!film.tmdbId && yearCheck(film, filmYear)) return film; // page lacks an id
      continue;
    }
    if (yearCheck(film, year)) return film;
  }
  if (nearMiss) return nearMiss;

  console.log(`[LB-MUBI] Not found on Letterboxd: "${title}" (${year ?? "?"}, tmdb=${tmdbId}) tried ${candidates.join(", ")}`);
  return null;
}

/** Likely Letterboxd slugs, most probable first, de-duplicated. */
function slugCandidates({ titles, year }) {
  const out = [];
  const add = (s) => { if (s && !out.includes(s)) out.push(s); };
  const y = year ? parseInt(year, 10) : null;
  const bases = [...new Set(titles.map(titleToSlug).filter(Boolean))];

  for (const base of bases) { add(base); if (y) add(`${base}-${y}`); }
  // Letterboxd dates films by first release (often a festival the year
  // before), so its year can be one off
  if (y) for (const base of bases) { add(`${base}-${y - 1}`); add(`${base}-${y + 1}`); }
  return out.slice(0, 8);
}

/**
 * TMDB movie search → the matching film, or null when it can't tell.
 * With a year: exact title + same year (exact year preferred over ±1),
 * narrowed to the film's language when known. Without a year: the exact-title
 * film only if it clearly dominates any namesakes. exactYearOnly drops the
 * ±1 fallback.
 */
async function searchTmdb(title, year, lang, exactYearOnly = false) {
  try {
    const params = new URLSearchParams({ api_key: TMDB_API_KEY, query: title, include_adult: "false" });
    const data = await tmdbGet(`/3/search/movie?${params}`);
    if (!data) return null;
    const { results = [] } = data;

    // Letters of any script (MUBI has many Japanese, Korean… titles)
    const norm = (s) => (s ?? "").toLowerCase().normalize("NFD")
      .replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]/gu, "");
    const want = norm(title);
    if (!want) return null;
    let pool = results.filter((m) => norm(m.title) === want || norm(m.original_title) === want);
    pool.sort((a, b) => (b.vote_count || 0) - (a.vote_count || 0));
    // Same title in several languages (remakes are common): keep the
    // film in the language MUBI lists, when that leaves any
    if (lang) {
      const inLang = pool.filter((m) => m.original_language === lang);
      if (inLang.length) pool = inLang;
    }

    if (year) {
      // Same year wins; ±1 only covers festival-vs-release dating
      const exact = pool.find((m) => m.release_date && yearDiff(m.release_date.slice(0, 4), year) === 0);
      if (exact || exactYearOnly) return exact ?? null;
      return pool.find((m) => m.release_date && yearDiff(m.release_date.slice(0, 4), year) === 1) ?? null;
    }

    if (pool.length === 1) return pool[0];
    if (pool.length > 1) {
      const [a, b] = pool;
      if ((a.vote_count || 0) >= 50 && (a.vote_count || 0) >= 10 * (b.vote_count || 0)) return a;
    }
    return null;
  } catch (err) {
    console.warn("[LB-MUBI] TMDB lookup failed:", err.message);
    return null;
  }
}

/** GET from TMDB, trying each host until one answers. */
async function tmdbGet(path) {
  for (const host of TMDB_HOSTS) {
    try {
      const res = await fetch(host + path, { signal: AbortSignal.timeout(8000) });
      if (res.ok) return await res.json();
      if (res.status === 401 || res.status === 404) return null; // same answer on any host
    } catch { /* blocked / timed out: try the next host */ }
  }
  return null;
}

/**
 * Fetches letterboxd.com/film/{slug}/.
 * → parsed film, or null if there's no such page.
 * Throws when Letterboxd refuses (rate limit / challenge), so nothing is cached.
 */
function fetchFilm(slug) {
  return limited(async () => {
    const res = await fetch(`https://letterboxd.com/film/${slug}/`, { credentials: "omit" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Letterboxd HTTP ${res.status}`);

    const finalSlug = res.url.match(/letterboxd\.com\/film\/([^/?#]+)/)?.[1];
    if (!finalSlug) return null;
    return parseFilmPage(await res.text(), finalSlug);
  });
}

function parseFilmPage(html, slug) {
  let rating = null;
  let ratingCount = null;
  let name = null;

  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const json = JSON.parse(
        m[1].trim().replace(/^\/\*\s*<!\[CDATA\[\s*\*\//, "").replace(/\/\*\s*\]\]>\s*\*\/$/, "").trim()
      );
      for (const entry of Array.isArray(json) ? json : [json]) {
        name ??= entry.name ?? null;
        if (entry.aggregateRating) {
          const v = parseFloat(entry.aggregateRating.ratingValue);
          const c = parseInt(entry.aggregateRating.ratingCount, 10);
          if (!isNaN(v)) rating = v;
          if (!isNaN(c)) ratingCount = c;
        }
      }
    } catch { /* malformed JSON-LD */ }
  }

  if (rating == null) {
    const meta = html.match(/<meta[^>]+name=["']twitter:data2["'][^>]+content=["']([\d.]+)\s+out\s+of\s+5["']/i);
    if (meta) rating = parseFloat(meta[1]);
  }

  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i)?.[1];
  const year =
    og?.match(/\((\d{4})\)\s*$/)?.[1] ??
    html.match(/class=["'](?:releaseyear|releasedate)["'][^>]*>\s*<a[^>]*>(\d{4})</i)?.[1] ??
    html.match(/href=["']\/films\/year\/(\d{4})\//)?.[1] ??
    null;

  const tmdbId = html.match(/data-tmdb-id=["'](\d+)["']/)?.[1] ?? null;
  const title = decodeEntities(name ?? og?.replace(/\s*\(\d{4}\)\s*$/, "") ?? slug);

  return {
    rating: rating == null || isNaN(rating) ? null : Math.round(rating * 100) / 100,
    ratingCount,
    title,
    year,
    tmdbId,
    slug,
    url: `https://letterboxd.com/film/${slug}/`,
  };
}

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
