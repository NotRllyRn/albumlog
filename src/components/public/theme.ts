"use client";

import { useSyncExternalStore } from "react";

import { themeStorageKey } from "@/components/public/theme-script";

export type Theme = "light" | "dark";

const listeners = new Set<() => void>();

function readTheme(): Theme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function setTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(themeStorageKey, theme);
  } catch {
    // Private mode or blocked storage: the theme still applies for this page view.
  }
  for (const listener of listeners) listener();
}

export function useTheme() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readTheme,
    () => "light" as Theme,
  );
}

function subscribeMedia(query: string) {
  return (listener: () => void) => {
    const media = window.matchMedia(query);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  };
}

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
const subscribeReducedMotion = subscribeMedia(reducedMotionQuery);

export function useReducedMotion() {
  return useSyncExternalStore(subscribeReducedMotion, () => window.matchMedia(reducedMotionQuery).matches, () => false);
}

export function prefersReducedMotion() {
  return window.matchMedia(reducedMotionQuery).matches;
}

/** True on touch-first devices, where the first tap previews a sleeve instead of opening it. */
export function isTouchPrimary() {
  return window.matchMedia("(hover: none)").matches;
}
