"use client";

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";

interface UseAutoHideResult {
  /** Nothing has moved for a while. */
  hidden: boolean;
  /** For `onClickCapture` around the buttons: ignores a tap that only brought them back. */
  ignoreRevealingTap: (event: MouseEvent) => void;
}

/** Hides controls that lie over a video until the mouse moves or the screen is tapped. */
export function useAutoHide(delayMs: number, enabled: boolean): UseAutoHideResult {
  const [hidden, setHidden] = useState(false);
  const revealedByTapRef = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let isHidden = false;
    let lastX = -1;
    let lastY = -1;

    const hide = () => {
      isHidden = true;
      setHidden(true);
    };
    let timer = setTimeout(hide, delayMs);
    const show = () => {
      isHidden = false;
      setHidden(false);
      clearTimeout(timer);
      timer = setTimeout(hide, delayMs);
    };

    const onPress = () => {
      revealedByTapRef.current = isHidden;
      show();
    };
    const onMove = (event: PointerEvent) => {
      // Browsers also send this when the page changes under a mouse at rest.
      if (event.screenX === lastX && event.screenY === lastY) return;
      lastX = event.screenX;
      lastY = event.screenY;
      show();
    };

    // Capture, so the video's own controls can't keep these events to themselves.
    window.addEventListener("pointerdown", onPress, true);
    window.addEventListener("pointermove", onMove, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", onPress, true);
      window.removeEventListener("pointermove", onMove, true);
      setHidden(false);
      revealedByTapRef.current = false;
    };
  }, [delayMs, enabled]);

  const ignoreRevealingTap = useCallback((event: MouseEvent) => {
    // `detail` is 0 for a click made with the keyboard.
    if (!revealedByTapRef.current || event.detail === 0) return;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return { hidden, ignoreRevealingTap };
}
