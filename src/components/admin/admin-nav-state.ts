"use client";

export type AdminViewSnapshot = {
  windowY: number;
  scrollers: Array<{ key: string; top: number }>;
  details: Array<{ key: string; open: boolean }>;
};

const storageKey = "albumlog_admin_nav_state_v1";
const maxEntries = 30;
const memoryStore = new Map<string, AdminViewSnapshot>();

function readStorage(): Record<string, AdminViewSnapshot> {
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, AdminViewSnapshot>) : {};
  } catch {
    return {};
  }
}

function writeStorage(key: string, snapshot: AdminViewSnapshot) {
  memoryStore.set(key, snapshot);
  try {
    const all = readStorage();
    delete all[key];
    all[key] = snapshot;
    const keys = Object.keys(all);
    if (keys.length > maxEntries) {
      for (const old of keys.slice(0, keys.length - maxEntries)) delete all[old];
    }
    window.sessionStorage.setItem(storageKey, JSON.stringify(all));
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}

export function loadAdminViewSnapshot(routeKey: string): AdminViewSnapshot | null {
  const mem = memoryStore.get(routeKey);
  if (mem) return mem;
  const stored = readStorage()[routeKey];
  if (stored) {
    memoryStore.set(routeKey, stored);
    return stored;
  }
  return null;
}

function scrollerKey(el: Element, index: number) {
  const id = el.getAttribute("id");
  if (id) return `#${id}`;
  const aria = el.getAttribute("aria-label");
  if (aria) return `${el.tagName}:${aria}`;
  const sectionHeading = el.closest("section")?.querySelector("h2,h3")?.textContent?.trim().slice(0, 40);
  if (sectionHeading) return `${el.tagName}:${sectionHeading}:${index}`;
  return `${el.tagName}:${index}`;
}

function detailsKey(el: HTMLDetailsElement, index: number) {
  const summary = el.querySelector(":scope > summary")?.textContent?.trim().replace(/\s+/g, " ").slice(0, 60) ?? "";
  return `${index}:${summary}`;
}

export function captureAdminViewSnapshot(routeKey: string, mainEl: HTMLElement | null) {
  if (typeof window === "undefined" || !mainEl) return;
  const scrollers: Array<{ key: string; top: number }> = [];
  const allEls = mainEl.querySelectorAll<HTMLElement>("*");
  let scrollerIdx = 0;
  for (const el of allEls) {
    if (el.scrollHeight > el.clientHeight + 2) {
      const idx = scrollerIdx++;
      if (el.scrollTop > 0) {
        scrollers.push({ key: scrollerKey(el, idx), top: Math.round(el.scrollTop) });
      }
    }
  }

  const details: Array<{ key: string; open: boolean }> = [];
  const allDetails = mainEl.querySelectorAll<HTMLDetailsElement>("details");
  allDetails.forEach((el, idx) => {
    details.push({ key: detailsKey(el, idx), open: el.open });
  });

  writeStorage(routeKey, {
    windowY: Math.round(window.scrollY),
    scrollers,
    details,
  });
}

export function applyAdminViewSnapshot(snapshot: AdminViewSnapshot, mainEl: HTMLElement | null) {
  if (typeof window === "undefined" || !mainEl) return;

  if (snapshot.details.length > 0) {
    const byKey = new Map(snapshot.details.map((d) => [d.key, d.open]));
    const allDetails = mainEl.querySelectorAll<HTMLDetailsElement>("details");
    allDetails.forEach((el, idx) => {
      const savedOpen = byKey.get(detailsKey(el, idx));
      if (savedOpen !== undefined && el.open !== savedOpen) {
        el.open = savedOpen;
      }
    });
  }

  if (snapshot.scrollers.length > 0) {
    const byKey = new Map(snapshot.scrollers.map((s) => [s.key, s.top]));
    const allEls = mainEl.querySelectorAll<HTMLElement>("*");
    let scrollerIdx = 0;
    for (const el of allEls) {
      if (el.scrollHeight > el.clientHeight + 2) {
        const idx = scrollerIdx++;
        const savedTop = byKey.get(scrollerKey(el, idx));
        if (savedTop !== undefined) {
          el.scrollTop = savedTop;
        }
      }
    }
  }

  if (snapshot.windowY > 0) {
    window.scrollTo({ top: snapshot.windowY, behavior: "instant" as ScrollBehavior });
  }
}
