"use client";

import { useEffect, useRef } from "react";

/** Phones often drop a request made in the first moments after waking up. */
const WAKE_DELAY_MS = 400;

/**
 * Call `poll` every `intervalMs` while `active` and the page is visible, plus
 * once shortly after the page becomes visible again. Each call waits for the
 * previous one, so a slow network can't pile them up.
 */
export function usePolling(poll: () => Promise<void>, active: boolean, intervalMs: number) {
  const pollRef = useRef(poll);
  useEffect(() => {
    pollRef.current = poll;
  }, [poll]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const schedule = (delay: number, once: boolean) => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        await pollRef.current();
        if (!stopped && !once && document.visibilityState === "visible") schedule(intervalMs, false);
      }, delay);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") schedule(WAKE_DELAY_MS, !active);
      else clearTimeout(timer);
    };

    // Going back to a page the browser kept in memory.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) onVisibility();
    };

    if (active) schedule(intervalMs, false);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, intervalMs]);
}
