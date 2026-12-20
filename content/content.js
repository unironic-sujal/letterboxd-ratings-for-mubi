/**
 * content.js — Letterboxd Ratings for MUBI
 *
 * MUBI film cards have an empty link to the film laid over its still:
 *   <div>
 *     <div><div><img alt="Taxi moto"></div></div>
 *     <div><div></div><a href="/en/in/films/taxi-moto"></a></div>
 *     <h3>TAXI MOTO</h3> …
 * MUBI's markup uses generated class names, so cards are found from the
 * link: up to the nearest image of that one film. The badge goes on the
 * overlay (or the image's box), top-right.
 *
 * On a film's own page (/films/{slug}) a badge is added after the title.
 *
 * The background worker asks MUBI's API for the film's title, original
 * titles and year, matches it on TMDB and accepts a Letterboxd page only if
 * it is that film. Series get no badge.
 */

// ── Global guard: suppress "Extension context invalidated" errors ──────────
window.addEventListener("unhandledrejection", (event) => {
  const msg = event.reason?.message ?? String(event.reason ?? "");
  if (
    msg.includes("Extension context invalidated") ||
    msg.includes("Could not establish connection") ||
    msg.includes("receiving end does not exist")
  ) {
    event.preventDefault();
  }
}, { capture: true });

(() => {
  const KEY_ATTR = "lbmubiKey"; // host.dataset.lbmubiKey = film slug being shown
  const STATE_ATTR = "lbmubiState";
  const CARD_SEL = 'a[href*="/films/"]';
  let dead = false;

  // ── Settings ────────────────────────────────────────────────────────────

  let settings = {
    enabled:       true,
    showBadge:     true,
    showHoverCard: true,
    minRating:     0,
  };

  chrome.storage.local.get("lbmubi_settings", (result) => {
    settings = { ...settings, ...(result?.lbmubi_settings ?? {}) };
    applyAllSettings();
    scan();
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (!changes["lbmubi_settings"]) return;
    const wasEnabled = settings.enabled;
    settings = { ...settings, ...(changes["lbmubi_settings"].newValue ?? {}) };
    applyAllSettings();
    if (settings.enabled && !wasEnabled) scan();
  });

  function badgeVisible(rating) {
    if (!settings.enabled || !settings.showBadge) return false;
    return !(settings.minRating > 0 && rating < settings.minRating);
  }

  function applyAllSettings() {
    document.querySelectorAll(".kym-badge").forEach((badge) => {
      badge.style.display = badgeVisible(parseFloat(badge.dataset.rating ?? "0")) ? "" : "none";
    });
    if (!settings.enabled || !settings.showHoverCard) removeHoverCard();
  }

  // ── Messaging ───────────────────────────────────────────────────────────

  async function msg(payload) {
    if (dead) return null;
    if (!chrome?.runtime?.id) { dead = true; return null; }
    try {
      return await chrome.runtime.sendMessage(payload);
    } catch (err) {
      if (String(err?.message).includes("context invalidated")) dead = true;
      return null;
    }
  }

  // ── Utilities ───────────────────────────────────────────────────────────

  const fmtCount = (n) => {
    if (!n || isNaN(n)) return "";
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return Math.round(n / 1e3) + "K";
    return String(n);
  };
  const fmtR = (r) => Number(r).toFixed(2);
  const tierOf = (r) => (r >= 4 ? "green" : r >= 3 ? "orange" : r >= 2 ? "amber" : "red");
  const esc  = (s) => String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  function starBar(rating) {
    let h = "";
    for (let i = 1; i <= 5; i++) {
      const f = Math.min(1, Math.max(0, rating - (i - 1)));
      const cls = f >= 0.75 ? "full" : f >= 0.25 ? "half" : "empty";
      h += `<span class="kym-star kym-star-${cls}">★</span>`;
    }
    return h;
  }

  /** "/en/in/films/perfect-days" → "perfect-days" (not /films/x/trailer etc.) */
  function slugFromHref(href) {
    try {
      const path = new URL(href, location.origin).pathname;
      return path.match(/\/films\/([a-z0-9-]+)\/?$/)?.[1] ?? null;
    } catch { return null; }
  }

  /** MUBI's catalogue is per country: "/en/in/…" → "in" */
  function pageCountry() {
    return location.pathname.match(/^\/[a-z]{2}(?:-[a-z]{2})?\/([a-z]{2})(?:\/|$)/i)?.[1]?.toLowerCase() ?? "us";
  }

  // ── Card discovery ──────────────────────────────────────────────────────

  const cardOfHost = new WeakMap(); // badge host → its film link

  /** Does el sit over the image (same box, give or take)? */
  function covers(el, img) {
    const a = el.getBoundingClientRect(), b = img.getBoundingClientRect();
    if (!b.width || !b.height) return false;
    return a.width >= b.width * 0.8 && a.height >= b.height * 0.8 &&
      Math.abs(a.top - b.top) < 24 && Math.abs(a.left - b.left) < 24;
  }

  function describeCard(card) {
    const slug = slugFromHref(card.getAttribute("href"));
    if (!slug) return null;

    let img = card.querySelector("img");
    let host = null;
    if (img) {
      // Link wrapping the still
      host = img.parentElement;
      if (host?.tagName === "PICTURE") host = host.parentElement;
    } else {
      // MUBI's usual card: an empty link laid over the still, beside it
      //   <div> <div><div><img></div></div> <div><div/><a href="/films/x"></a></div> </div>
      let box = card.parentElement;
      for (let i = 0; box && i < 4; i++, box = box.parentElement) {
        img = box.querySelector("img");
        if (img) break;
      }
      if (!img || !box) return null;
      // A card's still fills its link; in the page-top banner the link spans
      // the whole banner and the nearest images are logos (title, festival)
      const lr = card.getBoundingClientRect();
      const ir = (img.getBoundingClientRect().width ? img : img.parentElement).getBoundingClientRect();
      if (!lr.width || !lr.height || ir.width * ir.height < 0.5 * lr.width * lr.height) return null;
      // Gone up to a row of several films: not this film's card
      const slugs = new Set([...box.querySelectorAll(CARD_SEL)].map((a) => slugFromHref(a.getAttribute("href"))));
      if (slugs.size > 1) return null;
      // On the overlay (above MUBI's clickable layer) when it covers the still
      host = covers(card.parentElement, img) ? card.parentElement : img.parentElement;
    }
    if (!host || host === document.body) return null;

    const title = (img.getAttribute("alt") || card.getAttribute("aria-label")
      || card.getAttribute("title") || "").trim();
    return { card, host, id: slug, title };
  }

  function scan() {
    if (!settings.enabled || dead) return;

    for (const card of document.querySelectorAll(CARD_SEL)) {
      const info = describeCard(card);
      if (!info) continue;
      const { host, id } = info;
      const current = host.dataset[KEY_ATTR];

      if (current === id && host.dataset[STATE_ATTR] === "failed") {
        if (!retryDue(id)) continue;
      } else if (current === id) {
        if (host.dataset[STATE_ATTR] === "done" && !host.querySelector(":scope > .kym-badge")) {
          ratingById.get(id)?.then((data) => {
            if (host.dataset[KEY_ATTR] === id) renderBadge(host, data);
          });
        }
        continue;
      }

      // New card, or a card re-used for another title
      clearHost(host);
      cardOfHost.set(host, card);
      host.dataset[KEY_ATTR] = id;
      host.dataset[STATE_ATTR] = "pending";
      io.observe(host);
    }
    decorateFilmPage();
    decorateExpandedTiles();
  }

  function clearHost(host) {
    io.unobserve(host);
    host.querySelector(":scope > .kym-badge")?.remove();
    delete host.dataset[KEY_ATTR];
    delete host.dataset[STATE_ATTR];
  }

  // ── Rating lookup ───────────────────────────────────────────────────────

  const ratingById = new Map(); // video id → Promise<data|null|undefined>
  const failedAt = new Map();
  const RETRY_AFTER_MS = 60_000;

  function retryDue(id) {
    const t = failedAt.get(id);
    if (t === undefined) return true;
    if (Date.now() - t < RETRY_AFTER_MS) return false;
    failedAt.delete(id);
    ratingById.delete(id);
    return true;
  }

  // Resolves to the rating data, null (nothing to show), or undefined
  // (transient failure, retried later)
  function getRating(info) {
    if (!ratingById.has(info.id)) {
      const p = lookupRating(info).catch(() => undefined);
      ratingById.set(info.id, p);
      p.then((data) => { if (data === undefined) failedAt.set(info.id, Date.now()); });
    }
    return ratingById.get(info.id);
  }

  async function lookupRating({ id, title }) {
    const cacheKey = `slug:${id}`;
    const cached = await msg({ type: "GET_CACHED", cacheKey });
    if (cached?.hit) return cached.data;
    if (dead) return undefined;

    const res = await msg({ type: "GET_RATING", cacheKey, slug: id, country: pageCountry(), title });
    if (!res?.success) return undefined;
    return res.data;
  }

  async function processHost(host) {
    const card = cardOfHost.get(host);
    const info = card?.isConnected ? describeCard(card) : null;
    if (!info || host.dataset[KEY_ATTR] !== info.id) return;

    host.dataset[STATE_ATTR] = "loading";
    const data = await getRating(info);
    if (host.dataset[KEY_ATTR] !== info.id) return; // card changed meanwhile

    if (data === undefined) {
      host.dataset[STATE_ATTR] = "failed";
      setTimeout(scheduleScan, RETRY_AFTER_MS + 1000);
      return;
    }
    host.dataset[STATE_ATTR] = "done";
    renderBadge(host, data);
  }

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      io.unobserve(e.target);
      if (settings.enabled) processHost(e.target);
      else { delete e.target.dataset[KEY_ATTR]; delete e.target.dataset[STATE_ATTR]; }
    }
  }, { rootMargin: "300px 600px" });

  // ── Badge + hover card ──────────────────────────────────────────────────

  function renderBadge(host, data, inline = false) {
    host.querySelector(":scope > .kym-badge")?.remove();
    if (!data || data.rating == null || isNaN(data.rating)) return;

    if (!inline && getComputedStyle(host).position === "static") host.style.position = "relative";

    const badge = document.createElement("div");
    badge.className = `kym-badge kym-badge-${tierOf(data.rating)}${inline ? " kym-badge-inline" : ""}`;
    badge.textContent = fmtR(data.rating);
    badge.dataset.rating = String(data.rating);
    badge.title = "Letterboxd rating: open on Letterboxd";
    badge.setAttribute("role", "link");
    if (!badgeVisible(data.rating)) badge.style.display = "none";

    // Hover and click are handled by position (see below): MUBI's layers
    // over the still catch the pointer before it reaches the badge
    badgeData.set(badge, data);
    host.appendChild(badge);
  }

  const badgeData = new WeakMap(); // badge → rating data

  let hoverCard = null;
  let hoverTimer = null;

  function removeHoverCard() {
    clearTimeout(hoverTimer);
    hoverCard?.remove();
    hoverCard = null;
  }

  function scheduleHoverCardRemoval() {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      if (hoverCard && !hoverCard.matches(":hover")) removeHoverCard();
    }, 200);
  }

  function showHoverCard(badge, data) {
    if (!settings.enabled || !settings.showHoverCard) return;
    removeHoverCard();

    const count = fmtCount(data.ratingCount);
    const tier  = tierOf(data.rating);

    const hc = document.createElement("div");
    hc.className = "kym-hover-card";
    hc.innerHTML = `
      <a class="kym-hc-inner" href="${esc(data.url)}" target="_blank" rel="noopener noreferrer">
        <div class="kym-hc-header">
          <span class="kym-hc-title">${esc(data.title ?? "")}</span>
          ${data.year ? `<span class="kym-hc-year">${esc(data.year)}</span>` : ""}
        </div>
        <div class="kym-hc-stats-row">
          <div class="kym-hc-stars">${starBar(data.rating)}</div>
          <span class="kym-hc-score kym-text-${tier}">${fmtR(data.rating)}</span>
          ${count ? `<span class="kym-hc-count">${count} ratings</span>` : ""}
        </div>
        <div class="kym-hc-footer">View on Letterboxd ↗</div>
      </a>`;
    document.body.appendChild(hc);
    hoverCard = hc;

    const b = badge.getBoundingClientRect();
    const r = hc.getBoundingClientRect();
    const gap = 8;
    let top = b.top - r.height - gap;
    if (top < gap) top = b.bottom + gap;
    const left = Math.min(Math.max(gap, b.left), document.documentElement.clientWidth - r.width - gap); // excludes the scrollbar
    hc.style.top  = `${top}px`;
    hc.style.left = `${left}px`;
    requestAnimationFrame(() => hc.classList.add("kym-hover-card-visible"));

    hc.addEventListener("mouseleave", scheduleHoverCardRemoval);
  }

  // Page scroll only: carousels scroll internally
  window.addEventListener("scroll", () => { removeHoverCard(); setHotBadge(null); }, { passive: true });

  // ── Hover and click by position ─────────────────────────────────────────
  // MUBI lays its film link, title and trailer preview over the still, so
  // the badge never receives mouse events itself. Find the badge under the
  // pointer from the badges' positions instead.

  function badgeAt(x, y) {
    for (const b of document.querySelectorAll(".kym-badge")) {
      if (b.style.display === "none" || !badgeData.has(b)) continue;
      const r = b.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return b;
    }
    return null;
  }

  let hotBadge = null;
  function setHotBadge(badge) {
    if (badge === hotBadge) return;
    hotBadge?.classList.remove("kym-hot");
    hotBadge = badge;
    badge?.classList.add("kym-hot");
  }

  let moveFrame = 0;
  document.addEventListener("pointermove", (e) => {
    if (moveFrame) return;
    const { clientX: x, clientY: y } = e;
    moveFrame = requestAnimationFrame(() => {
      moveFrame = 0;
      const badge = badgeAt(x, y);
      if (badge === hotBadge) return;
      setHotBadge(badge);
      if (badge) showHoverCard(badge, badgeData.get(badge));
      else if (hoverCard) scheduleHoverCardRemoval();
    });
  }, { passive: true });

  // Capture phase, before MUBI's link opens the film page
  for (const type of ["pointerdown", "mousedown"]) {
    window.addEventListener(type, (e) => {
      if (badgeAt(e.clientX, e.clientY)) e.stopPropagation();
    }, true);
  }
  window.addEventListener("click", (e) => {
    const badge = e.button === 0 && badgeAt(e.clientX, e.clientY);
    if (!badge) return;
    e.preventDefault();
    e.stopPropagation();
    const url = badgeData.get(badge)?.url;
    if (url) window.open(url, "_blank", "noopener,noreferrer");
  }, true);

  // ── Expanded tile: badge beside the Watch / rate buttons ────────────────
  // Hovering a tile opens a panel over it (trailer, Watch, synopsis) in a
  // layer above the card, so the card's badge is hidden. The panel's rate
  // button names the film: data-testid="rating-button-{slug}".

  function decorateExpandedTiles() {
    for (const btn of document.querySelectorAll('button[data-testid^="rating-button-"]')) {
      const slug = btn.dataset.testid.slice("rating-button-".length);
      if (!/^[a-z0-9-]+$/.test(slug)) continue;

      // On the film's own page the badge is beside the title already
      if (slugFromHref(location.pathname) === slug) continue;

      // The row holding Watch and this button (a few levels up at most)
      let row = btn.parentElement;
      for (let i = 0; row && i < 4 && ![...row.querySelectorAll("button")].some((b) => b !== btn); i++) row = row.parentElement;
      if (!row || ![...row.querySelectorAll("button")].some((b) => b !== btn)) continue;

      if (row.dataset[KEY_ATTR] === slug) {
        if (!row.querySelector(":scope > .kym-badge")) {
          ratingById.get(slug)?.then((data) => {
            if (row.dataset[KEY_ATTR] === slug && !row.querySelector(":scope > .kym-badge")) renderBadge(row, data, true);
          });
        }
        continue;
      }
      row.dataset[KEY_ATTR] = slug;
      row.querySelector(":scope > .kym-badge")?.remove();
      getRating({ id: slug, title: "" }).then((data) => {
        if (row.dataset[KEY_ATTR] === slug) renderBadge(row, data, true);
      });
    }
  }

  // ── A film's own page: badge after the title ────────────────────────────

  function decorateFilmPage() {
    const slug = slugFromHref(location.pathname);
    const h1 = slug ? document.querySelector("h1") : null;
    document.querySelectorAll("h1 > .kym-badge-inline").forEach((b) => {
      if (b.parentElement !== h1 || h1?.dataset[KEY_ATTR] !== slug) b.remove();
    });
    if (!h1) return;
    if (h1.dataset[KEY_ATTR] === slug) {
      // MUBI re-rendered the title and dropped the badge: put it back
      if (!h1.querySelector(":scope > .kym-badge")) {
        ratingById.get(slug)?.then((data) => {
          if (h1.dataset[KEY_ATTR] === slug && !h1.querySelector(":scope > .kym-badge")) renderBadge(h1, data, true);
        });
      }
      return;
    }

    h1.dataset[KEY_ATTR] = slug;
    getRating({ id: slug, title: h1.textContent.trim() }).then((data) => {
      if (h1.dataset[KEY_ATTR] === slug && slugFromHref(location.pathname) === slug) {
        renderBadge(h1, data, true);
      }
    });
  }

  // ── Observe the SPA ─────────────────────────────────────────────────────

  let scanTimer = null;
  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 250);
  }

  new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "attributes") { scheduleScan(); return; }
      for (const n of m.addedNodes) {
        if (!(n instanceof Element) || !n.classList.contains("kym-badge")) { scheduleScan(); return; }
      }
      for (const n of m.removedNodes) {
        if (!(n instanceof Element) || !n.classList.contains("kym-badge")) { scheduleScan(); return; }
      }
    }
  }).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["href", "src"], // cards re-used for another film
  });

  // Cards in carousels and tabs are laid out (and only then recognised) when
  // they come into view, often without any change the observer above sees
  window.addEventListener("scroll", scheduleScan, { passive: true, capture: true });
  window.addEventListener("resize", scheduleScan, { passive: true });
  setInterval(() => { if (!document.hidden) scheduleScan(); }, 3000);

  scan();
})();
