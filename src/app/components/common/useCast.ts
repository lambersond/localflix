"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const SDK_SRC = "https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1";

// The framework is a page-global singleton; guard load + init so multiple mounts
// (or React StrictMode's double-invoke) don't re-load the script or re-init.
let sdkPromise: Promise<boolean> | null = null;
let castOptionsSet = false;

export interface CastMediaOptions {
  url: string;
  contentType: string;
  title: string;
  poster: string | null;
  currentTime: number;
}

/** Whether the Cast SDK can run here; "unavailable" means use a fallback. */
export type CastSdkStatus = "loading" | "ready" | "unavailable";

export interface UseCastResult {
  sdkStatus: CastSdkStatus;
  /** A Cast device is on the network (button should show). */
  available: boolean;
  /** A cast session is active — drive playback remotely. */
  connected: boolean;
  deviceName: string | null;
  remoteCurrentTime: number;
  remoteDuration: number;
  remotePaused: boolean;
  requestSession: () => Promise<void>;
  loadMedia: (opts: CastMediaOptions) => Promise<void>;
  playOrPause: () => void;
  seek: (seconds: number) => void;
  stopCasting: () => void;
}

/**
 * Load the sender SDK once; resolves to whether it's usable in this browser.
 * The SDK is built on `navigator.presentation`, which browsers only expose in a
 * secure context, so on plain-HTTP LAN addresses (and iOS) it can never work —
 * skip the third-party download there and let the caller fall back.
 */
function loadSdk(): Promise<boolean> {
  sdkPromise ??= new Promise((resolve) => {
    if (!("presentation" in navigator)) {
      resolve(false);
      return;
    }
    window.__onGCastApiAvailable = (isAvailable) => {
      // The SDK can report success with only half of itself loaded.
      resolve(isAvailable && !!window.cast?.framework && !!window.chrome?.cast);
    };
    const script = document.createElement("script");
    script.src = SDK_SRC;
    script.async = true;
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });
  return sdkPromise;
}

/** The CastContext, initialized with the default media receiver on first use. */
function castContext(): CastContextInstance | null {
  const w = window;
  if (!w.cast?.framework || !w.chrome?.cast) return null;
  const context = w.cast.framework.CastContext.getInstance();
  if (!castOptionsSet) {
    context.setOptions({
      receiverApplicationId: w.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
      autoJoinPolicy: w.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
    });
    castOptionsSet = true;
  }
  return context;
}

export function useCast(onEnded?: () => void): UseCastResult {
  const [sdkStatus, setSdkStatus] = useState<CastSdkStatus>("loading");
  const [available, setAvailable] = useState(false);
  const [connected, setConnected] = useState(false);
  const [deviceName, setDeviceName] = useState<string | null>(null);
  const [remoteCurrentTime, setRemoteCurrentTime] = useState(0);
  const [remoteDuration, setRemoteDuration] = useState(0);
  const [remotePaused, setRemotePaused] = useState(false);

  const playerRef = useRef<CastRemotePlayer | null>(null);
  const controllerRef = useRef<CastRemotePlayerController | null>(null);
  const onEndedRef = useRef(onEnded);

  useEffect(() => {
    onEndedRef.current = onEnded;
  }, [onEnded]);

  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => void) | undefined;

    void loadSdk().then((usable) => {
      if (cancelled) return;
      const w = window;
      const context = usable ? castContext() : null;
      if (!context || !w.cast?.framework) {
        setSdkStatus("unavailable");
        return;
      }
      setSdkStatus("ready");
      const fw = w.cast.framework;

      const onCastState = () => {
        setAvailable(context.getCastState() !== fw.CastState.NO_DEVICES_AVAILABLE);
      };
      context.addEventListener(fw.CastContextEventType.CAST_STATE_CHANGED, onCastState);
      onCastState();

      const player = new fw.RemotePlayer();
      const controller = new fw.RemotePlayerController(player);
      playerRef.current = player;
      controllerRef.current = controller;

      const onConnect = () => {
        setConnected(player.isConnected);
        setDeviceName(context.getCurrentSession()?.getCastDevice()?.friendlyName ?? null);
      };
      const onTime = () => setRemoteCurrentTime(player.currentTime);
      const onDuration = () => setRemoteDuration(player.duration);
      const onPaused = () => setRemotePaused(player.isPaused);
      const onMediaLoaded = () => {
        if (!player.isMediaLoaded && player.isConnected) onEndedRef.current?.();
      };

      const events = fw.RemotePlayerEventType;
      controller.addEventListener(events.IS_CONNECTED_CHANGED, onConnect);
      controller.addEventListener(events.CURRENT_TIME_CHANGED, onTime);
      controller.addEventListener(events.DURATION_CHANGED, onDuration);
      controller.addEventListener(events.IS_PAUSED_CHANGED, onPaused);
      controller.addEventListener(events.IS_MEDIA_LOADED_CHANGED, onMediaLoaded);
      onConnect();

      cleanup = () => {
        context.removeEventListener(fw.CastContextEventType.CAST_STATE_CHANGED, onCastState);
        controller.removeEventListener(events.IS_CONNECTED_CHANGED, onConnect);
        controller.removeEventListener(events.CURRENT_TIME_CHANGED, onTime);
        controller.removeEventListener(events.DURATION_CHANGED, onDuration);
        controller.removeEventListener(events.IS_PAUSED_CHANGED, onPaused);
        controller.removeEventListener(events.IS_MEDIA_LOADED_CHANGED, onMediaLoaded);
      };
    });

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, []);

  const requestSession = useCallback(async () => {
    await castContext()?.requestSession();
  }, []);

  const loadMedia = useCallback(async (opts: CastMediaOptions) => {
    const w = window;
    const session = castContext()?.getCurrentSession();
    if (!session || !w.chrome?.cast) return;
    const mediaInfo = new w.chrome.cast.media.MediaInfo(opts.url, opts.contentType);
    const metadata = new w.chrome.cast.media.GenericMediaMetadata();
    metadata.title = opts.title;
    if (opts.poster) metadata.images = [{ url: opts.poster }];
    mediaInfo.metadata = metadata;
    const request = new w.chrome.cast.media.LoadRequest(mediaInfo);
    request.currentTime = opts.currentTime;
    request.autoplay = true;
    await session.loadMedia(request);
  }, []);

  const playOrPause = useCallback(() => controllerRef.current?.playOrPause(), []);

  const seek = useCallback((seconds: number) => {
    const player = playerRef.current;
    const controller = controllerRef.current;
    if (!player || !controller) return;
    const max = player.duration || seconds;
    player.currentTime = Math.max(0, Math.min(seconds, max));
    controller.seek();
  }, []);

  const stopCasting = useCallback(() => {
    castContext()?.getCurrentSession()?.endSession(true);
  }, []);

  return {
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
  };
}
