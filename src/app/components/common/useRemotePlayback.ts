"use client";

import { useCallback, useEffect, useState, type RefObject } from "react";

export interface UseRemotePlaybackResult {
  /** The browser can send this video to a nearby device (button should show). */
  available: boolean;
  /** The video is currently playing on another device. */
  connected: boolean;
  /** Apple browsers send to AirPlay devices, everything else to Google Cast. */
  isAirPlay: boolean;
  /** Open the browser's device picker (also how the user disconnects). */
  prompt: () => void;
}

/**
 * Casting built into the browser's own `<video>` element.
 *
 * This is the fallback for when the Google Cast SDK can't run, which is common:
 * the SDK needs `navigator.presentation`, and browsers only expose that on HTTPS
 * (or localhost) — so it never works on a plain `http://192.168.x.x` address —
 * and it doesn't exist on iOS at all. The Remote Playback API has neither limit.
 * The `<video>` element stays the source of truth while remote, so progress
 * saving and the native controls keep working unchanged.
 */
export function useRemotePlayback(
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
): UseRemotePlaybackResult {
  const [available, setAvailable] = useState(false);
  const [connected, setConnected] = useState(false);
  const [isAirPlay, setIsAirPlay] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    // Missing on browsers without the API, whatever the DOM types say.
    const remote = video?.remote as RemotePlayback | undefined;
    if (!enabled || !video || !remote) return;

    let cancelled = false;
    let watchId: number | null = null;

    const onState = () => setConnected(remote.state === "connected");
    remote.addEventListener("connect", onState);
    remote.addEventListener("disconnect", onState);

    remote
      .watchAvailability((isAvailable) => {
        if (!cancelled) setAvailable(isAvailable);
      })
      .then((id) => {
        if (cancelled) void remote.cancelWatchAvailability(id).catch(() => {});
        else watchId = id;
      })
      .catch((err: unknown) => {
        // Low-power devices refuse to scan in the background. The device picker
        // still works there, so offer the button rather than hiding it.
        if (!cancelled && err instanceof DOMException && err.name === "NotSupportedError") {
          setAvailable(true);
        }
      })
      .finally(() => {
        if (!cancelled) setIsAirPlay("webkitShowPlaybackTargetPicker" in video);
      });

    return () => {
      cancelled = true;
      remote.removeEventListener("connect", onState);
      remote.removeEventListener("disconnect", onState);
      if (watchId !== null) void remote.cancelWatchAvailability(watchId).catch(() => {});
    };
  }, [enabled, videoRef]);

  const prompt = useCallback(() => {
    // Rejects when the user dismisses the picker — nothing to report.
    void videoRef.current?.remote?.prompt().catch(() => {});
  }, [videoRef]);

  return { available, connected, isAirPlay, prompt };
}
