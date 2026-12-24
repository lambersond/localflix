import type { CastAction, CastSessionView, CastState } from "@/lib/chromecast/session";

/** Client side of `/api/cast/*`: casting that the server drives. */

export type { CastSessionView };

export interface TvDevice {
  id: string;
  name: string;
}

export class CastApiError extends Error {
  constructor(
    message: string,
    /** The TV is in use; asking again with `replace` will take it over. */
    readonly busy = false,
  ) {
    super(message);
  }
}

async function call<T>(path: string, timeoutMs: number, body?: object): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/cast/${path}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      ...(body && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
  } catch {
    throw new CastApiError("Couldn't reach the LocalFlix server.");
  }
  const data = (await res.json().catch(() => null)) as (T & { error?: string; busy?: boolean }) | null;
  if (!res.ok || !data) {
    throw new CastApiError(data?.error ?? "Something went wrong.", data?.busy === true);
  }
  return data;
}

export function fetchDevices(refresh: boolean) {
  return call<{ devices: TvDevice[]; needsAddress: boolean }>(
    `devices${refresh ? "?refresh=1" : ""}`,
    20_000,
  );
}

export function fetchSessions() {
  return call<{ sessions: CastSessionView[] }>("sessions", 4_000);
}

export function playOnTv(body: {
  deviceId: string;
  playableId: string;
  position: number;
  replace: boolean;
}) {
  return call<{ session: CastSessionView }>("play", 25_000, body);
}

export function controlTv(sessionId: string, action: CastAction, seconds?: number) {
  return call<{ session: CastSessionView }>("control", 12_000, { sessionId, action, seconds });
}

const LIVE_STATES: ReadonlySet<CastState> = new Set([
  "connecting",
  "buffering",
  "playing",
  "paused",
  "reconnecting",
]);

export function isLive(session: CastSessionView): boolean {
  return LIVE_STATES.has(session.state);
}

/** The headline for a session, in words. */
export function describeSession({ state, deviceName, error }: CastSessionView): string {
  switch (state) {
    case "connecting":
      return `Starting on ${deviceName}…`;
    case "buffering":
      return `Loading on ${deviceName}…`;
    case "playing":
    case "paused":
      return `Casting to ${deviceName}`;
    case "reconnecting":
      return `Reconnecting to ${deviceName}…`;
    case "ended":
      return `Finished on ${deviceName}`;
    case "stopped":
      return `Stopped on ${deviceName}`;
    case "replaced":
      return `${deviceName} is playing something else now`;
    case "lost":
    case "failed":
      return error ?? `Couldn't play on ${deviceName}`;
  }
}
