"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { describeSession, isLive, type CastSessionView } from "../cast/api";
import CastIcon from "../cast/CastIcon";
import CastPanel, { PILL_CLASS } from "../cast/CastPanel";
import TvPicker from "../cast/TvPicker";
import { useTvSession } from "../cast/useTvSession";

import { useAutoHide } from "./useAutoHide";
import { useCast } from "./useCast";
import { useRemotePlayback } from "./useRemotePlayback";

interface VideoPlayerProps {
  src: string;
  title: string;
  backHref: string;
  playableId: string;
  resumeSeconds: number;
  /** MIME type sent to the Cast device (the device needs it to pick a decoder). */
  castContentType: string;
  /** Poster shown on the Cast device; relative `/tmdb-img/...` or null. */
  posterUrl: string | null;
  /** Origin the Cast device should fetch from, if not the page's own. */
  castBaseUrl: string | null;
  /** This video is already on a TV: show its controls instead of playing here. */
  initialTvSession: CastSessionView | null;
}

const SAVE_INTERVAL_SECONDS = 10;
const HIDE_BUTTONS_AFTER_MS = 3000;

export default function VideoPlayer({
  src,
  title,
  backHref,
  playableId,
  resumeSeconds,
  castContentType,
  posterUrl,
  castBaseUrl,
  initialTvSession,
}: Readonly<VideoPlayerProps>) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const lastSavedRef = useRef(0);

  const [castError, setCastError] = useState<string | null>(null);
  // Casting can't reach a stream served from localhost — flag it to hint the user.
  const [isLocalhost] = useState(
    () =>
      typeof window !== "undefined" &&
      ["localhost", "127.0.0.1", "::1"].includes(window.location.hostname),
  );

  // Called by the Cast hook when remote media ends/unloads.
  const endedRef = useRef<() => void>(() => {});
  const onRemoteEnded = useCallback(() => endedRef.current(), []);
  const {
    sdkStatus,
    available,
    connected,
    deviceName,
    remoteCurrentTime,
    remoteDuration,
    remotePaused,
    requestSession,
    loadMedia,
    playOrPause,
    seek,
    stopCasting,
  } = useCast(onRemoteEnded);
  // Plain-HTTP pages and iPhones have no Cast SDK. There, the server casts on
  // our behalf, and the browser's own casting (AirPlay) is a second option.
  const usesServer = sdkStatus === "unavailable";
  const remote = useRemotePlayback(videoRef, usesServer);
  const tv = useTvSession(playableId, initialTvSession);
  const tvIsLive = tv.session !== null && isLive(tv.session);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Also when polling finds the cast: hiding the picker isn't enough, as it would
  // come back once the cast is over.
  if (pickerOpen && tv.session) setPickerOpen(false);
  const canCast = (available || usesServer) && !connected && !tv.session;

  // Only while the video plays here: on a TV, this page is the remote control.
  const playsHere = !connected && !tv.session && !remote.connected;
  const { hidden, ignoreRevealingTap } = useAutoHide(HIDE_BUTTONS_AFTER_MS, playsHere);
  // A button reached with the keyboard always shows.
  const fadeClass = hidden ? "opacity-0 focus-visible:opacity-100" : "";

  /** Where local playback should start, or carry on after the TV. */
  const startAtRef = useRef(initialTvSession?.position ?? resumeSeconds);

  // Keep the active playback position/duration in a ref so the various save
  // paths (which close over stale state) always read the live source: the Cast
  // device when connected, otherwise the local <video>.
  const castStateRef = useRef({ connected: false, time: 0, duration: 0 });
  useEffect(() => {
    castStateRef.current = { connected, time: remoteCurrentTime, duration: remoteDuration };
  }, [connected, remoteCurrentTime, remoteDuration]);

  // The server saves progress for a TV it's driving. This page's idea of the
  // position may be hours old by the time a locked phone wakes up.
  const onTvRef = useRef(initialTvSession !== null);
  useEffect(() => {
    onTvRef.current = tv.session !== null;
    if (tv.session) videoRef.current?.pause();
  }, [tv.session]);

  const saveProgress = useCallback(() => {
    if (onTvRef.current) return;
    const cast = castStateRef.current;
    const v = videoRef.current;
    let position: number;
    let duration: number | null;
    if (cast.connected) {
      position = cast.time;
      duration = cast.duration > 0 ? cast.duration : null;
    } else if (v && v.readyState > 0) {
      // Before it has loaded, its position is 0, whatever was saved before.
      position = v.currentTime;
      duration = Number.isFinite(v.duration) ? v.duration : null;
    } else {
      return;
    }
    if (!Number.isFinite(position)) return;
    const payload = JSON.stringify({ playableId, position, duration });
    const blob = new Blob([payload], { type: "application/json" });
    if (navigator.sendBeacon) {
      navigator.sendBeacon("/api/progress", blob);
    } else {
      void fetch("/api/progress", { method: "POST", body: payload, keepalive: true });
    }
    lastSavedRef.current = position;
  }, [playableId]);

  useEffect(() => {
    endedRef.current = saveProgress;
  }, [saveProgress]);

  // Local playback: resume + progress reporting (only drives while not casting).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    function onLoadedMetadata() {
      const v = videoRef.current;
      if (!v) return;
      const startAt = startAtRef.current;
      if (startAt > 1 && startAt < v.duration - 1) v.currentTime = startAt;
    }

    function onTimeUpdate() {
      if (castStateRef.current.connected) return; // Cast is the source of truth
      const v = videoRef.current;
      if (!v) return;
      if (Math.abs(v.currentTime - lastSavedRef.current) >= SAVE_INTERVAL_SECONDS) {
        saveProgress();
      }
    }

    function onVisibility() {
      if (document.visibilityState === "hidden") saveProgress();
    }

    // On a slow phone the video can load before this script does.
    if (video.readyState > 0) onLoadedMetadata();
    video.addEventListener("loadedmetadata", onLoadedMetadata);
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("pause", saveProgress);
    video.addEventListener("ended", saveProgress);
    globalThis.addEventListener("pagehide", saveProgress);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      saveProgress();
      video.removeEventListener("loadedmetadata", onLoadedMetadata);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("pause", saveProgress);
      video.removeEventListener("ended", saveProgress);
      globalThis.removeEventListener("pagehide", saveProgress);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [saveProgress]);

  // Periodic save while casting (remote time updates ~1/s via state).
  useEffect(() => {
    if (!connected) return;
    if (Math.abs(remoteCurrentTime - lastSavedRef.current) >= SAVE_INTERVAL_SECONDS) {
      saveProgress();
    }
  }, [connected, remoteCurrentTime, saveProgress]);

  /** Where a cast should start: where this page's player is. */
  const getCastStart = useCallback(() => {
    const v = videoRef.current;
    if (!v || v.readyState === 0) return startAtRef.current; // hasn't loaded yet
    // At the end there's nothing left to play, so start over, as Play does.
    return v.currentTime >= v.duration - 1 ? 0 : v.currentTime;
  }, []);

  // Start casting on connect: pause local, fling the file to the device with a
  // resume position. One retry if the first load fails, so a transient hiccup
  // doesn't end the session.
  const castStartedRef = useRef(false);
  useEffect(() => {
    if (!connected) {
      castStartedRef.current = false;
      return;
    }
    if (castStartedRef.current) return;
    castStartedRef.current = true;

    const startAt = getCastStart();
    videoRef.current?.pause();

    const base = castBaseUrl ?? window.location.href;
    const url = new URL(src, base).href;
    const poster = posterUrl ? new URL(posterUrl, base).href : null;

    let cancelled = false;
    const attempt = (canRetry: boolean) => {
      loadMedia({ url, contentType: castContentType, title, poster, currentTime: startAt })
        .then(() => {
          if (!cancelled) setCastError(null);
        })
        .catch(() => {
          if (cancelled) return;
          if (canRetry) {
            setCastError("Reconnecting to your cast device…");
            setTimeout(() => attempt(false), 1500);
          } else {
            setCastError("Couldn't play this video on the cast device.");
          }
        });
    };
    attempt(true);

    return () => {
      cancelled = true;
    };
  }, [connected, loadMedia, src, posterUrl, castBaseUrl, castContentType, title, getCastStart]);

  // On disconnect, resume the local element near the last remote position.
  const lastRemoteTimeRef = useRef(0);
  useEffect(() => {
    if (connected && remoteCurrentTime > 0) lastRemoteTimeRef.current = remoteCurrentTime;
  }, [connected, remoteCurrentTime]);
  const wasConnectedRef = useRef(false);
  useEffect(() => {
    if (connected) {
      wasConnectedRef.current = true;
      return;
    }
    if (!wasConnectedRef.current) return;
    wasConnectedRef.current = false;
    setCastError(null);
    const v = videoRef.current;
    if (v && lastRemoteTimeRef.current > 0) {
      v.currentTime = lastRemoteTimeRef.current;
      void v.play().catch(() => {});
    }
    saveProgress();
  }, [connected, saveProgress]);

  const castToTv = useCallback(
    async (deviceId: string, replace: boolean) => {
      videoRef.current?.pause();
      await tv.play(deviceId, getCastStart(), replace);
      onTvRef.current = true;
    },
    [tv, getCastStart],
  );

  /** Back to this page's own player, from where the TV got to. */
  const leaveTv = useCallback(
    (position: number, keepWatching: boolean) => {
      const v = videoRef.current;
      startAtRef.current = position;
      if (v && v.readyState > 0) v.currentTime = position;
      // Browsers may refuse to start by themselves; the play button is there.
      if (keepWatching) void v?.play().catch(() => {});
      tv.leave();
    },
    [tv],
  );

  const stopTv = useCallback(async () => {
    const final = await tv.control("stop");
    // If the TV couldn't be reached, say so rather than playing in both places.
    if (final?.state === "stopped") leaveTv(final.position, true);
  }, [tv, leaveTv]);

  // Explicit rather than a toggle on the server: another phone may have just
  // done the same thing.
  const toggleTv = useCallback(
    () => void tv.control(tv.session?.state === "paused" ? "play" : "pause"),
    [tv],
  );

  // Keyboard controls target whichever player is active.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (tv.session) {
        if (!tvIsLive) return;
        if (event.key === " ") {
          event.preventDefault();
          toggleTv();
        } else if (event.key === "ArrowRight") void tv.control("seekBy", 10);
        else if (event.key === "ArrowLeft") void tv.control("seekBy", -10);
        return;
      }
      const cast = castStateRef.current;
      if (cast.connected) {
        switch (event.key) {
          case " ":
            event.preventDefault();
            playOrPause();
            break;
          case "ArrowRight":
            seek(cast.time + 10);
            break;
          case "ArrowLeft":
            seek(cast.time - 10);
            break;
        }
        return;
      }
      const video = videoRef.current;
      if (!video) return;
      switch (event.key) {
        case " ":
          event.preventDefault();
          if (video.paused) video.play();
          else video.pause();
          break;
        case "ArrowRight":
          video.currentTime = Math.min(video.currentTime + 10, video.duration || Infinity);
          break;
        case "ArrowLeft":
          video.currentTime = Math.max(video.currentTime - 10, 0);
          break;
      }
    }
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [playOrPause, seek, tv, tvIsLive, toggleTv]);

  return (
    <div className="fixed inset-0 z-50 bg-black">
      <div
        className="contents"
        onClickCapture={ignoreRevealingTap}
        // Focus left behind by a mouse click would keep a button from fading.
        onMouseDown={(event) => event.preventDefault()}
      >
        <Link
          href={backHref}
          className={`absolute left-4 top-4 z-20 ${PILL_CLASS} duration-300 ${fadeClass}`}
        >
          <span aria-hidden>←</span> Back
        </Link>

        {canCast && (
          <button
            type="button"
            onClick={() => {
              if (available) void requestSession().catch(() => {});
              else setPickerOpen(true);
            }}
            className={`absolute right-4 top-4 z-10 cursor-pointer ${PILL_CLASS} duration-300 ${fadeClass}`}
            aria-label="Cast to a device"
          >
            <CastIcon className="size-5" />
            {remote.connected ? "Casting" : "Cast"}
          </button>
        )}
      </div>

      {canCast && available && isLocalhost && !castBaseUrl && (
        <p
          className={`absolute right-4 top-16 z-10 max-w-xs rounded bg-black/70 px-3 py-2 text-right text-xs text-yellow-300 backdrop-blur transition duration-300 ${fadeClass}`}
        >
          Open this app by its LAN address (not localhost) so the cast device can reach the video.
        </p>
      )}

      {/* No caption tracks: this is a personal library without subtitle files. */}
      <video
        ref={videoRef}
        src={src}
        title={title}
        controls={!connected && !tv.session}
        autoPlay={initialTvSession === null}
        playsInline
        preload="metadata"
        // Hides the browser's own cast button (ours replaces it). Don't use
        // disableRemotePlayback for this: it turns off useRemotePlayback too.
        controlsList="noremoteplayback"
        className="h-full w-full bg-black"
      />

      {connected && (
        <CastPanel
          heading={`Casting to ${deviceName ?? "your device"}`}
          title={title}
          controls={{
            position: remoteCurrentTime,
            duration: remoteDuration,
            paused: remotePaused,
            onToggle: playOrPause,
            onSeekBy: (seconds) => seek(remoteCurrentTime + seconds),
          }}
          error={castError}
        >
          <button type="button" onClick={stopCasting} className={`cursor-pointer ${PILL_CLASS}`}>
            Stop casting
          </button>
        </CastPanel>
      )}

      {tv.session && (
        <CastPanel
          heading={describeSession(tv.session)}
          title={title}
          controls={
            tvIsLive
              ? {
                  position: tv.position,
                  duration: tv.session.duration,
                  paused: tv.session.state === "paused",
                  // Not while buffering: every skip buffers, and people tap it repeatedly.
                  disabled:
                    tv.syncing ||
                    tv.session.state === "connecting" ||
                    tv.session.state === "reconnecting",
                  onToggle: toggleTv,
                  onSeekBy: (seconds) => void tv.control("seekBy", seconds),
                }
              : undefined
          }
          error={tv.error}
        >
          {tvIsLive ? (
            <button
              type="button"
              onClick={() => void stopTv()}
              className={`cursor-pointer ${PILL_CLASS}`}
            >
              Stop casting
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                if (tv.outdated) window.location.replace(`/watch/${playableId}`);
                else if (tv.session!.state === "ended") leaveTv(0, false);
                else leaveTv(tv.session!.position, true);
              }}
              className={`cursor-pointer ${PILL_CLASS}`}
            >
              {tv.session.state === "ended" ? "Close" : "Watch here"}
            </button>
          )}
        </CastPanel>
      )}

      {pickerOpen && (
        <TvPicker
          onPick={castToTv}
          onClose={() => setPickerOpen(false)}
          browserOption={
            remote.available
              ? {
                  label: remote.isAirPlay ? "AirPlay…" : "Other devices…",
                  onSelect: remote.prompt,
                }
              : null
          }
        />
      )}
    </div>
  );
}
