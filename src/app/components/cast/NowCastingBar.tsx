"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import type { CastAction } from "@/lib/chromecast/session";

import { controlTv, describeSession, fetchSessions, isLive, type CastSessionView } from "./api";
import { usePolling } from "./usePolling";

const POLL_MS = 5_000;
const BUTTON_CLASS =
  "cursor-pointer rounded-full px-3 py-2 text-sm font-medium transition hover:bg-white/10 disabled:cursor-default disabled:opacity-40";

/**
 * What the server is playing on TVs, on every page. The app may be closed and
 * reopened mid-film (it then starts on the home page), and this is the way back
 * to the controls. It also lets someone else at home pause.
 */
export default function NowCastingBar({
  initial,
}: Readonly<{ initial: CastSessionView[] }>) {
  const [sessions, setSessions] = useState(initial.filter(isLive));
  /** Why the last command didn't work. */
  const [problem, setProblem] = useState<string | null>(null);
  const pathname = usePathname();
  // The player covers the page there, with its own controls.
  const hidden = pathname.startsWith("/watch/");

  const refresh = useCallback(async () => {
    try {
      const result = await fetchSessions();
      setSessions(result.sessions.filter(isLive));
    } catch {
      // Keep showing what we last knew.
    }
  }, []);
  usePolling(refresh, sessions.length > 0 && !hidden, POLL_MS);

  // The layout isn't rendered again on in-app navigation, so look for a cast
  // that was just started from the player.
  useEffect(() => {
    if (hidden) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sets state after a fetch
    void refresh();
  }, [pathname, hidden, refresh]);

  async function control(session: CastSessionView, action: CastAction) {
    setProblem(null);
    try {
      const { session: now } = await controlTv(session.id, action);
      // The TV couldn't be reached to stop it, so it may well play on.
      if (now.state === "lost") setProblem(describeSession(now));
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "The TV didn't respond.");
    }
    await refresh();
  }

  if (hidden || (sessions.length === 0 && !problem)) return null;

  return (
    <aside
      aria-label="Playing on a TV"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-surface/95 px-4 pb-[env(safe-area-inset-bottom)] backdrop-blur"
    >
      {problem && (
        <div className="mx-auto flex max-w-3xl items-center gap-2 py-2" role="alert">
          <p className="min-w-0 flex-1 text-sm text-yellow-300">{problem}</p>
          <button type="button" onClick={() => setProblem(null)} className={BUTTON_CLASS}>
            OK
          </button>
        </div>
      )}
      {sessions.map((session) => {
        const paused = session.state === "paused";
        const text = (
          <>
            <span className="block truncate text-sm font-medium">{session.title}</span>
            <span className="block truncate text-xs text-muted">{describeSession(session)}</span>
          </>
        );
        return (
          <div key={session.id} className="mx-auto flex max-w-3xl items-center gap-2 py-2">
            {session.mine ? (
              <Link href={`/watch/${session.playableId}`} className="min-w-0 flex-1">
                {text}
              </Link>
            ) : (
              <div className="min-w-0 flex-1">{text}</div>
            )}
            <button
              type="button"
              disabled={!paused && session.state !== "playing"}
              onClick={() => void control(session, paused ? "play" : "pause")}
              className={BUTTON_CLASS}
            >
              {paused ? "Play" : "Pause"}
            </button>
            <button
              type="button"
              onClick={() => void control(session, "stop")}
              className={BUTTON_CLASS}
            >
              Stop
            </button>
          </div>
        );
      })}
    </aside>
  );
}
