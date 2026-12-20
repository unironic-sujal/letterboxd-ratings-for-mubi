# Letterboxd Ratings for MUBI

A Chrome extension that overlays **Letterboxd community ratings** on every film as you browse [MUBI](https://mubi.com) — no clicking, no searching, no account needed.

![License](https://img.shields.io/badge/license-MIT-00e054)

---

## Features

- **Instant badges** — Color-coded rating pills appear automatically on every film still
  - 🟢 **Green** — 4.0 and above
  - 🟠 **Orange** — 3.0–3.9
  - 🟡 **Amber** — 2.0–2.9
  - 🔴 **Red** — below 2.0

- **Everywhere you browse** — Now Showing, collections, search and "more like this" rows all get badges, and a film's own page shows its rating next to the title. Series are skipped

- **Out of the way** — The badge sits in the still's bottom-right corner, clear of the title and MUBI's mute control, stays visible while a tile plays its trailer, and appears beside the Watch button when a tile expands

- **Hover detail card** — Hover any badge to see title, year, star rating, rating count, and a direct Letterboxd link. Click the badge to open the film on Letterboxd

- **Right film, every time** — Each film's year and original-language titles come from MUBI itself, the film is matched on TMDB by title and year (falling back to the original title, so "Burning" finds 버닝), and a Letterboxd page is only accepted if it is that exact TMDB film. No badge is better than a wrong one

- **Min. rating filter** — Slider in the popup to hide badges below a score you set (e.g. only show ≥ 3.5)

- **Smart caching** — Ratings cached locally for 1, 7, or 30 days (your choice). Repeat visits are instant

- **Privacy first** — No account, no tracking, no personal data collected

---

## Installation

### Manual install (developer mode)
1. Download or clone this repo
2. Open Chrome and go to `chrome://extensions`
3. Enable **Developer mode** (top-right toggle)
4. Click **Load unpacked** and select the repo folder

---

## How it works

```
MUBI page loads
        ↓
content.js finds film cards: the empty link to /{lang}/{country}/films/{slug}
that MUBI lays over each still (IntersectionObserver + MutationObserver)
        ↓
Background worker checks the local cache
        ↓ (cache miss)
MUBI's API (api.mubi.com/v4/films/{slug}) → title, original titles, year,
film or series
        ↓ (films only)
TMDB search: same title + same year (±1 for festival dating), then the
original titles → TMDB id
        ↓
Letterboxd film pages tried by slug (title, title-year, original title…)
and accepted only when the page's TMDB id matches
        ↓
Result cached locally + badge added to the card
```

Letterboxd's `/tmdb/` redirect and search pages are behind a Cloudflare
check that extensions can't pass, which is why pages are found by slug.
The TMDB API is called through `api.tmdb.org` first, as some ISPs block
`api.themoviedb.org`.

---

## Project structure

```
letterboxd ratings for MUBI/
├── manifest.json
├── background/
│   ├── background.js     # Service worker — handles messages, cache TTL
│   ├── mubi.js           # Film details from MUBI's API
│   ├── letterboxd.js     # TMDB match + Letterboxd page lookup
│   └── cache.js          # chrome.storage.local TTL wrapper
├── content/
│   └── content.js        # Finds film cards, adds badges + hover card
├── ui/
│   └── styles.css        # Badge + hover card styles
├── popup/
│   ├── popup.html
│   ├── popup.js
│   └── popup.css
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

---

## Settings

| Setting | Description | Default |
|---|---|---|
| Enable extension | Master toggle | On |
| Badge on posters | Show rating pill on tiles | On |
| Hover detail card | Show expanded card on hover | On |
| Cache duration | 1 / 7 / 30 days | 7 days |
| Min. rating filter | Hide badges below this score | Off |

---

## Privacy

This extension does not collect any personal data. All processing happens locally in your browser. To identify each film it asks MUBI's public API for the film's title and year, without your cookies; it never reads your account, watchlist or viewing history. Ratings are fetched from letterboxd.com and the TMDB API (api.tmdb.org / api.themoviedb.org); only movie titles and years are sent. See [PRIVACY.md](PRIVACY.md).

---

## Contributing

Issues and pull requests are welcome! If a movie is showing the wrong rating, please open an issue with:
- The movie name
- The MUBI URL
- What rating was shown vs. what it should be

---

## License

MIT
