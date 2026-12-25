import { focusManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AWAY_AFTER_MS, isAway, watchPresence } from "@/lib/away";

describe("an unattended tab", () => {
  let stop: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    stop = watchPresence();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it("pauses polling after the limit and resumes on the first sign of life", () => {
    vi.advanceTimersByTime(AWAY_AFTER_MS - 1);
    expect(isAway()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(isAway()).toBe(true);
    expect(focusManager.isFocused()).toBe(false);
    window.dispatchEvent(new Event("pointermove"));
    expect(isAway()).toBe(false);
    expect(focusManager.isFocused()).toBe(true);
  });

  it("counts from the last sign of life, not from page load", () => {
    vi.advanceTimersByTime(AWAY_AFTER_MS - 1000);
    window.dispatchEvent(new Event("keydown"));
    vi.advanceTimersByTime(AWAY_AFTER_MS - 1000);
    expect(isAway()).toBe(false);
  });
});
