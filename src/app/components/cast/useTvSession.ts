"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import type { CastAction } from "@/lib/chromecast/session";

import { controlTv, fetchSessions, isLive, playOnTv, type CastSessionView } from "./api";
import { usePolling } from "./usePolling";

const POLL_MS = 2_000;
/** Long enough to read. Commands usually fail because of a moment's bad Wi-Fi. */
const SHOW_ERROR_MS = 6_000;

/**
 * This profile's live cast of a title, if there is one. The TV may have started
 * without the page hearing about it: the phone can lock while it's connecting,
 * or the browser can bring back an older page.
 */
function findStarted(sessions: CastSessionView[], playableId: string) {
  return sessions.find((s) => s.mine && s.playableId === playableId && isLive(s));
}

export interface UseTvSessionResult {
  /** The TV this player is controlling. Stays set after it ends, until `leave`. */
  session: CastSessionView | null;
  /** Playback position on the TV right now, estimated between polls. */
  position: number;
  /** The page just woke up and hasn't heard from the server yet. */
  syncing: boolean;
  /**
   * The server no longer knows this session (it restarted), so `position` may
   * be hours old. The saved position is the one to trust.
   */
  outdated: boolean;
  /** The last command failed. */
  error: string | null;
  play: (deviceId: string, position: number, replace: boolean) => Promise<void>;
  control: (action: CastAction, seconds?: number) => Promise<CastSessionView | null>;
  leave: () => void;
}

/**
 * This page as a remote control for a video the server is playing on a TV.
 * The server owns playback, so a failed or missed poll never means it stopped.
 */
export function useTvSession(
  playableId: string,
  initial: CastSessionView | null,
): UseTvSessionResult {
  const [session, setSession] = useState(initial);
  const [position, setPosition] = useState(initial?.position ?? 0);
  const [syncing, setSyncing] = useState(false);
  const [outdated, setOutdated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Bumped by every command, so an older poll's answer can't undo its effect. */
  const versionRef = useRef(0);

  const apply = useCallback((next: CastSessionView) => {
    setSession(next);
    setPosition(next.position);
    setSyncing(false);
    setOutdated(false);
  }, []);

  const live = session !== null && isLive(session);
  const poll = useCallback(async () => {
    if (session && !isLive(session)) return; // it's over; nothing will change
    const version = versionRef.current;
    try {
      const { sessions } = await fetchSessions();
      if (version !== versionRef.current) return;
      if (!session) {
        const started = findStarted(sessions, playableId);
        if (started) apply(started);
        return;
      }
      const next = sessions.find((s) => s.id === session.id);
      if (next) {
        apply(next);
        return;
      }
      setSession({
        ...session,
        state: "lost",
        error: `LocalFlix lost track of ${session.deviceName}. It may still be playing.`,
      });
      setOutdated(true);
    } catch {
      // Wi-Fi blip or a phone waking up. The next poll will tell.
    }
  }, [session, playableId, apply]);
  usePolling(poll, live, POLL_MS);

  const pollOnMount = useEffectEvent(poll);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sets state after a fetch
    void pollOnMount();
  }, []);

  useEffect(() => {
    if (!live) return;
    const onVisibility = () => setSyncing(true);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [live]);

  const playing = session?.state === "playing";
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setPosition((p) => p + 1), 1_000);
    return () => clearInterval(timer);
  }, [playing, session]);

  const play = useCallback(
    async (deviceId: string, from: number, replace: boolean) => {
      const next = await playOnTv({ deviceId, playableId, position: from, replace }).then(
        (reply) => reply.session,
        async (err: Error) => {
          // Only the answer may have been lost.
          const now = await fetchSessions().catch(() => null);
          const started = now && findStarted(now.sessions, playableId);
          if (!started) throw err;
          return started;
        },
      );
      versionRef.current++;
      setError(null);
      apply(next);
    },
    [playableId, apply],
  );

  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(null), SHOW_ERROR_MS);
    return () => clearTimeout(timer);
  }, [error]);

  const sessionId = session?.id;
  const control = useCallback(
    async (action: CastAction, seconds?: number) => {
      if (!sessionId) return null;
      versionRef.current++;
      try {
        const { session: next } = await controlTv(sessionId, action, seconds);
        versionRef.current++;
        setError(null);
        apply(next);
        return next;
      } catch (err) {
        setError(err instanceof Error ? err.message : "The TV didn't respond.");
        return null;
      }
    },
    [sessionId, apply],
  );

  const leave = useCallback(() => {
    versionRef.current++;
    setSession(null);
    setError(null);
  }, []);

  return { session, position, syncing, outdated, error, play, control, leave };
}
