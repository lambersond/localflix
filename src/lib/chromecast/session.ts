import { randomUUID } from "node:crypto";

import { getWatchProgress, recordProgress } from "@/db/queries";
import { parsePlayableId, type PlayableId } from "@/lib/media";

import type { CastDevice } from "./discovery";
import {
  CastConnection,
  NS_CONNECTION,
  NS_MEDIA,
  NS_RECEIVER,
  RECEIVER_ID,
  type CastPayload,
} from "./protocol";

/**
 * Playback on a Chromecast, driven by this server rather than by the phone.
 *
 * Phones suspend web pages when the screen locks, and iPhones can't talk to a
 * Chromecast from a web page at all. So the server holds the connection, keeps
 * the watch position saved, and phones are just remote controls that poll.
 */

/** Google's built-in player app; runs on every Cast device. */
const PLAYER_APP_ID = "CC1AD845";
/** Waking a sleeping TV and starting the player can take a while. */
const LAUNCH_TIMEOUT_MS = 60_000;
/** The TV reads the start of the file first, from disks that may be asleep. */
const LOAD_TIMEOUT_MS = 60_000;
const SAVE_INTERVAL_MS = 10_000;
/** Give up on a dropped connection after these waits (about two minutes). */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000];

export type CastState =
  | "connecting"
  | "buffering"
  | "playing"
  | "paused"
  /** Connection dropped; trying to get it back. The TV is likely still playing. */
  | "reconnecting"
  // Final states:
  | "ended"
  | "stopped"
  | "replaced"
  | "lost"
  | "failed";

const FINAL_STATES: ReadonlySet<CastState> = new Set([
  "ended",
  "stopped",
  "replaced",
  "lost",
  "failed",
]);

export interface CastRequest {
  playableId: string;
  profileId: number;
  title: string;
  contentType: string;
  mediaUrl: string;
  posterUrl: string | null;
  position: number;
}

/** What a phone gets to see. */
export interface CastSessionView {
  id: string;
  deviceName: string;
  playableId: string;
  title: string;
  state: CastState;
  position: number;
  duration: number | null;
  error: string | null;
  /** Started by the profile that's asking. */
  mine: boolean;
}

export type CastAction = "play" | "pause" | "stop" | "seekBy";

const PLAYBACK_FAILED =
  "The TV couldn't play this video. It may need converting to MP4 (see Admin), or the TV can't reach this server.";

/** The TV is showing something else; the caller may retry with `replace`. */
export class DeviceBusyError extends Error {}

interface ReceiverApp {
  appId?: string;
  displayName?: string;
  isIdleScreen?: boolean;
  sessionId?: string;
  transportId?: string;
}

interface MediaStatus {
  mediaSessionId?: number;
  playerState?: string;
  idleReason?: string;
  currentTime?: number;
  media?: { contentId?: string; duration?: number | null };
}

function appsOf(payload: CastPayload): ReceiverApp[] {
  const status = payload.status as { applications?: ReceiverApp[] } | undefined;
  return Array.isArray(status?.applications) ? status.applications : [];
}

function mediaStatusOf(payload: CastPayload): MediaStatus | null {
  return Array.isArray(payload.status) ? ((payload.status[0] as MediaStatus) ?? null) : null;
}

export class CastSession {
  readonly id = randomUUID();
  readonly playable: PlayableId;
  state: CastState = "connecting";
  error: string | null = null;

  private connection: CastConnection | null = null;
  private appSessionId: string | null = null;
  private transportId: string | null = null;
  private mediaSessionId: number | null = null;
  private position: number;
  /** When `position` was true, for working out where playback is now. */
  private positionAt = Date.now();
  private duration: number | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  /** A reconnect loop is running; there must never be two. */
  private recovering = false;
  /** We asked the TV to stop, so what it reports now isn't someone else's doing. */
  private stopping = false;
  /** Skips the TV hasn't answered yet; until then its position is out of date. */
  private pendingSeeks = 0;

  constructor(
    readonly device: CastDevice,
    readonly request: CastRequest,
  ) {
    const playable = parsePlayableId(request.playableId);
    if (!playable) throw new Error("invalid playable id");
    this.playable = playable;
    this.position = request.position;
  }

  get isLive(): boolean {
    return !FINAL_STATES.has(this.state);
  }

  get currentPosition(): number {
    // The device only reports its position when something changes.
    const elapsed = this.state === "playing" ? (Date.now() - this.positionAt) / 1000 : 0;
    const now = this.position + elapsed;
    return this.duration ? Math.min(now, this.duration) : now;
  }

  view(profileId: number): CastSessionView {
    return {
      id: this.id,
      deviceName: this.device.name,
      playableId: this.request.playableId,
      title: this.request.title,
      state: this.state,
      position: this.currentPosition,
      duration: this.duration,
      error: this.error,
      mine: this.request.profileId === profileId,
    };
  }

  /** Connect, and check nobody else is using the TV. */
  async open(replace: boolean): Promise<void> {
    try {
      const connection = await this.connect();
      const status = await connection.request(NS_RECEIVER, RECEIVER_ID, { type: "GET_STATUS" });
      const busyWith = replace ? null : await this.otherActivity(connection, appsOf(status));
      if (busyWith) throw new DeviceBusyError(busyWith);
    } catch (err) {
      if (err instanceof DeviceBusyError) {
        this.finish("stopped");
        throw err;
      }
      this.finish("failed", "Couldn't connect to the TV. Check that it's on.");
      throw err;
    }
  }

  /** Start the player and the video. Never rejects; the outcome is in `state`. */
  async play(): Promise<void> {
    let loading = false;
    try {
      const app = await this.launch();
      if (!this.isLive || !this.connection) {
        await this.closeUnwantedPlayer(app);
        return;
      }
      this.appSessionId = app.sessionId ?? null;
      this.transportId = app.transportId ?? null;
      this.connection.join(app.transportId!);

      const { mediaUrl, contentType, title, posterUrl, position } = this.request;
      loading = true;
      const reply = await this.connection.request(
        NS_MEDIA,
        app.transportId!,
        {
          type: "LOAD",
          autoplay: true,
          currentTime: position,
          media: {
            contentId: mediaUrl,
            contentType,
            streamType: "BUFFERED",
            metadata: {
              metadataType: 0,
              title,
              ...(posterUrl ? { images: [{ url: posterUrl }] } : {}),
            },
          },
        },
        LOAD_TIMEOUT_MS,
      );
      if (!this.isLive || this.stopping) return;
      if (reply.type === "LOAD_CANCELLED") {
        this.finish("replaced"); // another app loaded something at the same moment
        return;
      }
      const status = mediaStatusOf(reply);
      if (reply.type !== "MEDIA_STATUS" || status?.mediaSessionId === undefined) {
        console.warn(`[cast] ${this.device.name} refused ${mediaUrl}:`, JSON.stringify(reply));
        this.finish("failed", PLAYBACK_FAILED);
        return;
      }
      this.mediaSessionId = status.mediaSessionId;
      this.applyMediaStatus(status);
      if (this.isLive) {
        this.startSaving();
        void this.refresh(); // catch anything reported while the load was settling
      }
    } catch (err) {
      if (!this.isLive || this.stopping) {
        this.connection?.close(); // stopped or replaced while starting
        return;
      }
      console.warn(`[cast] couldn't start on ${this.device.name}:`, err);
      if (loading && !this.connection) {
        // The connection dropped, but the TV has been told what to play.
        await this.reconnect();
        return;
      }
      if (loading) await this.requestStop(this.connection); // or it might still start later
      this.finish("failed", "The TV didn't respond. Try again.");
    }
  }

  async control(action: CastAction, seconds = 0): Promise<void> {
    if (action === "stop") return this.stop();
    if (!this.connection || !this.transportId || this.mediaSessionId === null) {
      throw new Error("The TV isn't ready yet.");
    }
    if (action === "seekBy") {
      await this.seekBy(seconds);
    } else {
      await this.command({ type: action === "play" ? "PLAY" : "PAUSE" });
    }
    this.save();
  }

  private async command(payload: CastPayload): Promise<CastPayload> {
    const reply = await this.connection!.request(NS_MEDIA, this.transportId!, {
      ...payload,
      mediaSessionId: this.mediaSessionId,
    });
    if (reply.type !== "MEDIA_STATUS") throw new Error("The TV refused that.");
    return reply;
  }

  private async seekBy(seconds: number): Promise<void> {
    // Move our own idea of the position right away, so quick repeated taps add
    // up instead of all starting from the same spot.
    const target = Math.max(0, this.currentPosition + seconds);
    this.position = this.duration ? Math.min(target, this.duration) : target;
    this.positionAt = Date.now();
    this.pendingSeeks++;
    let reply: CastPayload | null = null;
    try {
      reply = await this.command({ type: "SEEK", currentTime: this.position });
    } finally {
      this.pendingSeeks--;
      const status = reply && mediaStatusOf(reply);
      if (this.pendingSeeks === 0 && this.isLive) {
        if (status) this.applyMediaStatus(status);
        else void this.refresh();
      }
    }
  }

  private async stop(): Promise<void> {
    this.save();
    if (!this.appSessionId) {
      // The player is still starting. `play` closes it once it's up.
      this.finish("stopped", null, false);
      return;
    }
    this.stopping = true;
    // While reconnecting there's no connection, but the TV is likely playing.
    const connection = this.connection ?? (await CastConnection.open(this.device.id).catch(() => null));
    const stopped = await this.requestStop(connection);
    connection?.close();
    if (stopped) this.finish("stopped");
    else {
      this.finish("lost", `Couldn't reach ${this.device.name} to stop it. It may still be playing.`);
    }
  }

  /** Close the player app. False if the TV didn't confirm. */
  private async requestStop(
    connection: CastConnection | null,
    sessionId = this.appSessionId,
  ): Promise<boolean> {
    if (!connection) return false;
    return connection.request(NS_RECEIVER, RECEIVER_ID, { type: "STOP", sessionId }, 3_000).then(
      () => true,
      () => false,
    );
  }

  /** The player came up after the user had already pressed stop. */
  private async closeUnwantedPlayer(app: ReceiverApp): Promise<void> {
    // Unless a newer session is using it: the player app is shared.
    if (this.state === "stopped" && !liveSessionOn(this.device.id)) {
      await this.requestStop(this.connection, app.sessionId);
    }
    this.connection?.close();
  }

  /** Another LocalFlix session is about to use this TV. */
  supersede(): void {
    this.save();
    this.finish("replaced");
  }

  // ── Connection ────────────────────────────────────────────────────────────

  private async connect(): Promise<CastConnection> {
    const connection = await CastConnection.open(this.device.id);
    if (!this.isLive) {
      connection.close();
      throw new Error("cast session is over");
    }
    this.connection = connection;
    connection.on("message", (msg) => this.onMessage(msg));
    connection.on("close", () => {
      if (this.connection !== connection) return;
      this.connection = null;
      // Before the video has loaded, whoever is awaiting a reply handles it.
      if (this.isLive && this.mediaSessionId !== null && !this.stopping && !this.recovering) {
        // A TV that loses power doesn't say goodbye, so this may be well after
        // it went quiet. Don't count that time as watched.
        this.freeze(connection.lastHeardAt);
        void this.reconnect();
      }
    });
    return connection;
  }

  /** What the TV is busy with, or null if it's free to use. */
  private async otherActivity(
    connection: CastConnection,
    apps: ReceiverApp[],
  ): Promise<string | null> {
    const app = apps.find((a) => !a.isIdleScreen && a.transportId);
    if (!app) return null;
    if (app.appId === PLAYER_APP_ID) {
      // The shared player lingers on screen after a video ends. That's free.
      connection.join(app.transportId!);
      const reply = await connection
        .request(NS_MEDIA, app.transportId!, { type: "GET_STATUS" }, 3_000)
        .catch(() => null);
      const media = reply && mediaStatusOf(reply);
      if (!media || media.playerState === "IDLE") return null;
      return "another video";
    }
    return app.displayName || "another app";
  }

  private async launch(): Promise<ReceiverApp> {
    const connection = this.connection;
    if (!connection) throw new Error("cast device disconnected");
    const isReady = (a: ReceiverApp) => a.appId === PLAYER_APP_ID && a.transportId && a.sessionId;

    // The reply can arrive before the app is up, with a later broadcast
    // announcing it — so watch every status, not just the reply.
    return new Promise<ReceiverApp>((resolve, reject) => {
      const done = (fn: () => void) => {
        clearTimeout(timer);
        connection.off("message", onStatus);
        connection.off("close", onClose);
        fn();
      };
      const onClose = () => done(() => reject(new Error("cast device disconnected")));
      const onStatus = (msg: { namespace: string; payload: CastPayload }) => {
        if (msg.namespace !== NS_RECEIVER) return;
        if (msg.payload.type === "LAUNCH_ERROR") {
          done(() => reject(new Error(`launch failed: ${String(msg.payload.reason)}`)));
          return;
        }
        const app = appsOf(msg.payload).find(isReady);
        if (app) done(() => resolve(app));
      };
      const timer = setTimeout(
        () => done(() => reject(new Error("player didn't start"))),
        LAUNCH_TIMEOUT_MS,
      );
      connection.on("message", onStatus);
      connection.on("close", onClose);
      connection
        .request(NS_RECEIVER, RECEIVER_ID, { type: "LAUNCH", appId: PLAYER_APP_ID }, LAUNCH_TIMEOUT_MS)
        .catch(() => {}); // the timer and close handler above report failures
    });
  }

  private async reconnect(): Promise<void> {
    this.recovering = true;
    try {
      await this.recover();
    } finally {
      this.recovering = false;
    }
  }

  /** Stop estimating: hold the position reached at a moment in the past. */
  private freeze(at: number): void {
    if (this.state === "playing" && at > this.positionAt) {
      this.position += (at - this.positionAt) / 1000;
    }
    this.positionAt = Date.now();
    this.state = "reconnecting";
  }

  private async recover(): Promise<void> {
    this.state = "reconnecting";
    for (const delay of RECONNECT_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (!this.isLive || this.stopping) return;
      try {
        const connection = await this.connect();
        const status = await connection.request(NS_RECEIVER, RECEIVER_ID, { type: "GET_STATUS" });
        if (!this.isLive || this.stopping) return;
        const app = appsOf(status).find((a) => a.sessionId === this.appSessionId);
        if (!app?.transportId) {
          this.finish("stopped");
          return;
        }
        this.transportId = app.transportId;
        connection.join(app.transportId);
        const reply = await connection.request(NS_MEDIA, app.transportId, { type: "GET_STATUS" });
        const media = mediaStatusOf(reply);
        if (!this.isLive || this.stopping) return;
        if (this.mediaSessionId === null) {
          // It dropped while loading, so this is the first we hear of the video.
          if (media?.mediaSessionId === undefined) throw new Error("still loading");
          if (media.media?.contentId && media.media.contentId !== this.request.mediaUrl) {
            this.finish("replaced");
            return;
          }
          this.mediaSessionId = media.mediaSessionId;
          this.startSaving();
        }
        if (!media) this.finish("stopped");
        else this.applyMediaStatus(media);
        // It may have said nothing useful yet ("idle", without a reason).
        if (this.state === "reconnecting") this.state = "buffering";
        return;
      } catch {
        if (!this.isLive || this.stopping) return;
        const stale = this.connection;
        this.freeze(stale?.lastHeardAt ?? this.positionAt);
        this.connection = null; // don't let its close event start a second loop
        stale?.close();
      }
    }
    this.finish("lost", `Lost contact with ${this.device.name}.`);
  }

  // ── Messages from the device ──────────────────────────────────────────────

  private onMessage(msg: { namespace: string; sourceId: string; payload: CastPayload }): void {
    if (!this.isLive || this.stopping || this.mediaSessionId === null) return;
    const { namespace, sourceId, payload } = msg;

    if (namespace === NS_MEDIA && sourceId === this.transportId && payload.type === "MEDIA_STATUS") {
      const status = mediaStatusOf(payload);
      if (status) {
        this.applyMediaStatus(status);
      } else {
        // An empty list: nothing is loaded any more.
        this.save();
        this.finish("stopped");
      }
    } else if (namespace === NS_RECEIVER && payload.type === "RECEIVER_STATUS") {
      const apps = appsOf(payload);
      if (this.recovering || apps.some((a) => a.sessionId === this.appSessionId)) return;
      this.save();
      // Another app on screen means someone took over; none means it was closed.
      this.finish(apps.some((a) => !a.isIdleScreen) ? "replaced" : "stopped");
    } else if (namespace === NS_CONNECTION && sourceId === this.transportId) {
      // The player is closing. A receiver status saying why normally follows.
      void this.connection
        ?.request(NS_RECEIVER, RECEIVER_ID, { type: "GET_STATUS" })
        .catch(() => {});
    }
  }

  private applyMediaStatus(status: MediaStatus): void {
    if (status.mediaSessionId !== undefined && status.mediaSessionId !== this.mediaSessionId) {
      this.save();
      this.finish("replaced");
      return;
    }
    // Sent only when it changes, so keep the last one we saw.
    const duration = status.media?.duration;
    if (typeof duration === "number" && duration > 0) this.duration = duration;

    if (status.playerState === "IDLE") {
      this.onIdle(status.idleReason);
      return;
    }
    if (
      this.pendingSeeks === 0 &&
      typeof status.currentTime === "number" &&
      Number.isFinite(status.currentTime)
    ) {
      this.position = status.currentTime;
      this.positionAt = Date.now();
    }
    if (status.playerState === "PLAYING") this.state = "playing";
    else if (status.playerState === "PAUSED") this.state = "paused";
    else this.state = "buffering";
  }

  private onIdle(reason: string | undefined): void {
    switch (reason) {
      case "FINISHED":
        // The idle status carries no useful position; the end is the end.
        if (this.duration) this.position = this.duration;
        this.positionAt = Date.now();
        this.save();
        this.finish("ended");
        break;
      case "INTERRUPTED":
        this.save();
        this.finish("replaced");
        break;
      case "ERROR":
        this.save();
        this.finish("failed", PLAYBACK_FAILED);
        break;
      case "CANCELLED":
        this.save();
        this.finish("stopped");
        break;
      // No reason yet: it's between loading and buffering.
    }
  }

  // ── Progress ──────────────────────────────────────────────────────────────

  private startSaving(): void {
    if (this.saveTimer) return;
    this.saveTimer = setInterval(async () => {
      // Ask first: it corrects any drift, and proves the TV is still playing.
      if ((await this.refresh()) && this.state === "playing") this.save();
    }, SAVE_INTERVAL_MS);
    this.saveTimer.unref();
  }

  /**
   * Ask for the current media status; the answer goes through `onMessage`.
   * False if there wasn't one. Never rejects.
   */
  private async refresh(): Promise<boolean> {
    if (!this.connection || !this.transportId) return false;
    return this.connection.request(NS_MEDIA, this.transportId, { type: "GET_STATUS" }).then(
      () => true,
      () => false,
    );
  }

  private save(): void {
    if (this.mediaSessionId === null) return; // nothing has played yet
    const position = this.currentPosition;
    if (!(position > 0)) return;
    const { kind, numericId, versionId } = this.playable;
    const { profileId } = this.request;
    try {
      const duration =
        this.duration ?? getWatchProgress(profileId, this.playable)?.durationSeconds ?? null;
      recordProgress(profileId, kind, numericId, position, duration, versionId);
    } catch (err) {
      // e.g. the profile was deleted mid-film. Runs from timers and socket
      // events, where a throw would take the whole server down.
      console.warn("[cast] couldn't save progress:", err);
    }
  }

  private finish(state: CastState, error: string | null = null, disconnect = true): void {
    if (!this.isLive) return;
    this.position = this.currentPosition;
    this.positionAt = Date.now();
    this.state = state;
    this.error = error;
    if (this.saveTimer) clearInterval(this.saveTimer);
    if (disconnect) this.connection?.close();
  }
}

// ── Registry ────────────────────────────────────────────────────────────────

/** How many finished sessions to remember, so a phone unlocked much later still
 * learns how its film ended and where. */
const KEEP_FINISHED = 20;

interface SessionStore {
  /** By session id, oldest first. */
  sessions: Map<string, CastSession>;
  /** By TV: a session that's connecting and may still be turned away. */
  opening: Map<string, CastSession>;
}

const globalForCast = globalThis as unknown as { __castSessions?: SessionStore };
const store = (globalForCast.__castSessions ??= { sessions: new Map(), opening: new Map() });

export function listSessions(): CastSession[] {
  return [...store.sessions.values()];
}

export function getSession(id: string): CastSession | null {
  return store.sessions.get(id) ?? null;
}

/** Whatever LocalFlix is playing, or about to play, on this TV. */
export function liveSessionOn(deviceId: string): CastSession | null {
  return (
    store.opening.get(deviceId) ??
    listSessions().find((s) => s.isLive && s.device.id === deviceId) ??
    null
  );
}

/** The live session playing this exact file for this profile, if any. */
export function liveSessionFor(profileId: number, playableId: string): CastSession | null {
  return (
    listSessions().find(
      (s) =>
        s.isLive && s.request.profileId === profileId && s.request.playableId === playableId,
    ) ?? null
  );
}

function remember(session: CastSession): void {
  store.sessions.set(session.id, session);
  const finished = listSessions().filter((s) => !s.isLive);
  for (const old of finished.slice(0, -KEEP_FINISHED)) store.sessions.delete(old.id);
}

/**
 * Start a video on a TV. Resolves once connected; loading continues in the
 * background. Throws DeviceBusyError unless `replace` is set.
 */
export async function startSession(
  device: CastDevice,
  request: CastRequest,
  replace: boolean,
): Promise<CastSession> {
  const current = liveSessionOn(device.id);
  if (current && !replace) throw new DeviceBusyError(current.request.title);

  const session = new CastSession(device, request);
  store.opening.set(device.id, session); // now, so a second phone sees it's taken
  try {
    await session.open(replace);
  } catch (err) {
    if (store.opening.get(device.id) === session) store.opening.delete(device.id);
    throw err;
  }
  if (store.opening.get(device.id) !== session) {
    session.supersede(); // someone else took over while we were connecting
    throw new DeviceBusyError("another video");
  }
  store.opening.delete(device.id);
  // Only now: had the TV been unreachable, the old film would carry on.
  liveSessionOn(device.id)?.supersede();
  remember(session);
  void session.play();
  return session;
}
