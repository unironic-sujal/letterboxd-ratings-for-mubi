/**
 * content.js — Letterboxd Ratings for MUBI
 *
 * MUBI film cards are links to the film's page with its still inside:
 *   <a href="/en/in/films/perfect-days"> … <img src="…/images/film/343977/…"> …
 * MUBI's markup uses generated class names, so cards are found by that
 * link shape only. The badge goes on the image's box.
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

  function describeCard(card) {
    const slug = slugFromHref(card.getAttribute("href"));
    const img = card.querySelector("img");
    if (!slug || !img) return null;
    let host = img.parentElement;
    if (host?.tagName === "PICTURE") host = host.parentElement;
    if (!host || host === card.parentElement) return null;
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
      host.dataset[KEY_ATTR] = id;
      host.dataset[STATE_ATTR] = "pending";
      io.observe(host);
    }
    decorateFilmPage();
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
    const card = host.closest(CARD_SEL);
    const info = card && describeCard(card);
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

    // The card opens the film on click: keep badge clicks for us
    badge.addEventListener("pointerdown", (e) => e.stopPropagation());
    badge.addEventListener("mousedown", (e) => e.stopPropagation());
    badge.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (data.url) window.open(data.url, "_blank", "noopener,noreferrer");
    });

    badge.addEventListener("mouseenter", () => showHoverCard(badge, data));
    badge.addEventListener("mouseleave", scheduleHoverCardRemoval);

    host.appendChild(badge);
  }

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
    const left = Math.min(Math.max(gap, b.left), window.innerWidth - r.width - gap);
    hc.style.top  = `${top}px`;
    hc.style.left = `${left}px`;
    requestAnimationFrame(() => hc.classList.add("kym-hover-card-visible"));

    hc.addEventListener("mouseleave", scheduleHoverCardRemoval);
  }

  // Page scroll only: carousels scroll internally
  window.addEventListener("scroll", removeHoverCard, { passive: true });

  // ── A film's own page: badge after the title ────────────────────────────

  function decorateFilmPage() {
    const slug = slugFromHref(location.pathname);
    const h1 = slug ? document.querySelector("h1") : null;
    document.querySelectorAll(".kym-badge-inline").forEach((b) => {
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

  scan();
})();
