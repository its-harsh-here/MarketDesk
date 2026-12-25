import { focusManager } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

/**
 * A tab nobody has touched for a while stops asking the server for updates. Polling from a forgotten tab keeps the
 * free server and its database awake around the clock, and the database's monthly allowance is counted in hours awake
 * (docs/DECISIONS.md #87). The first pointer, key, touch or scroll resumes everything and refreshes what is stale.
 */
export const AWAY_AFTER_MS = 15 * 60_000;
const SIGNS_OF_LIFE = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart", "scroll"] as const;

let away = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let lastReset = 0;
const listeners = new Set<() => void>();

export function isAway(): boolean {
  return away;
}

function set(next: boolean) {
  if (away === next) return;
  away = next;
  // Every polling query pauses while unfocused; `undefined` hands focus back to the tab's own visibility and
  // refetches what has become stale.
  focusManager.setFocused(next ? false : undefined);
  listeners.forEach((fn) => fn());
}

function alive() {
  const now = Date.now();
  if (!away && now - lastReset < 1000) return; // pointermove fires constantly: restart the timer once a second at most
  lastReset = now;
  clearTimeout(timer);
  timer = setTimeout(() => set(true), AWAY_AFTER_MS);
  set(false);
}

/** Starts watching for a person at this tab; returns the clean-up. */
export function watchPresence(): () => void {
  for (const e of SIGNS_OF_LIFE) window.addEventListener(e, alive, { passive: true, capture: true });
  const shown = () => {
    if (document.visibilityState === "visible") alive();
  };
  document.addEventListener("visibilitychange", shown);
  alive();
  return () => {
    clearTimeout(timer);
    lastReset = 0;
    for (const e of SIGNS_OF_LIFE) window.removeEventListener(e, alive, { capture: true });
    document.removeEventListener("visibilitychange", shown);
    set(false);
  };
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useAway(): boolean {
  return useSyncExternalStore(subscribe, isAway, () => false);
}
