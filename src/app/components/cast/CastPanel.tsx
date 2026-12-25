"use client";

import type { ReactNode } from "react";

import CastIcon from "./CastIcon";

function fmtTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

export const PILL_CLASS =
  "flex items-center gap-2 rounded-full bg-black/60 px-4 py-2 text-sm font-medium text-white backdrop-blur transition hover:bg-black/80";

interface CastPanelProps {
  heading: string;
  title: string;
  /** Omit to hide the playback controls, e.g. once it has finished. */
  controls?: {
    position: number;
    duration: number | null;
    paused: boolean;
    disabled?: boolean;
    onToggle: () => void;
    onSeekBy: (seconds: number) => void;
  };
  error: string | null;
  /** The button(s) under the controls. */
  children: ReactNode;
}

/** Covers the player while the video is on a TV; the page becomes its remote. */
export default function CastPanel({
  heading,
  title,
  controls,
  error,
  children,
}: Readonly<CastPanelProps>) {
  const seekClass =
    "cursor-pointer p-2 text-sm text-white/90 hover:text-white disabled:cursor-default disabled:opacity-40";
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-6 bg-black/85 px-6 text-center text-white">
      <CastIcon className="size-12" />
      <p className="max-w-md text-lg font-medium" role="status">
        {heading}
      </p>
      <p className="max-w-full truncate text-sm text-white/70 sm:max-w-md">{title}</p>
      {controls && (
        <>
          <div className="flex items-center gap-8">
            <button
              type="button"
              disabled={controls.disabled}
              onClick={() => controls.onSeekBy(-10)}
              className={seekClass}
              aria-label="Back 10 seconds"
            >
              « 10s
            </button>
            <button
              type="button"
              disabled={controls.disabled}
              onClick={controls.onToggle}
              className="cursor-pointer p-2 text-4xl leading-none hover:text-white/80 disabled:cursor-default disabled:opacity-40"
              aria-label={controls.paused ? "Play" : "Pause"}
            >
              {controls.paused ? "▶" : "⏸"}
            </button>
            <button
              type="button"
              disabled={controls.disabled}
              onClick={() => controls.onSeekBy(10)}
              className={seekClass}
              aria-label="Forward 10 seconds"
            >
              10s »
            </button>
          </div>
          <p className="text-sm tabular-nums text-white/60">
            {fmtTime(controls.position)} / {fmtTime(controls.duration ?? 0)}
          </p>
        </>
      )}
      {error && <p className="text-sm text-yellow-300">{error}</p>}
      <div className="flex flex-wrap justify-center gap-3">{children}</div>
    </div>
  );
}
