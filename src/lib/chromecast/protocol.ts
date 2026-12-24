import { EventEmitter } from "node:events";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

/**
 * A minimal CASTV2 client: the protocol a Chromecast speaks on TCP port 8009.
 *
 * Messages are JSON strings inside a small protobuf envelope, length-prefixed
 * over TLS. The envelope has seven fixed fields, so it's encoded by hand here
 * rather than pulling in the long-unmaintained `castv2` package and the old
 * protobufjs it depends on.
 */

export const NS_CONNECTION = "urn:x-cast:com.google.cast.tp.connection";
export const NS_HEARTBEAT = "urn:x-cast:com.google.cast.tp.heartbeat";
export const NS_RECEIVER = "urn:x-cast:com.google.cast.receiver";
export const NS_MEDIA = "urn:x-cast:com.google.cast.media";

/** The device itself, as opposed to an app running on it. */
export const RECEIVER_ID = "receiver-0";
const SENDER_ID = "sender-0";

const CAST_PORT = 8009;
const CONNECT_TIMEOUT_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 5_000;
/** No bytes at all for this long (several unanswered pings) ⇒ the link is dead. */
const SILENCE_LIMIT_MS = 20_000;
/** The protocol caps messages at 64 KB; anything bigger is not a Chromecast. */
const MAX_FRAME_BYTES = 64 * 1024;

export interface CastMessage {
  sourceId: string;
  destinationId: string;
  namespace: string;
  payload: string;
}

export type CastPayload = { type: string; requestId?: number } & Record<string, unknown>;

// ── Envelope encoding ───────────────────────────────────────────────────────

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  while (v > 0x7f) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function stringField(field: number, value: string): Buffer {
  const data = Buffer.from(value, "utf8");
  return Buffer.concat([varint((field << 3) | 2), varint(data.length), data]);
}

/** Encode one message, including its 4-byte length prefix. */
export function encodeFrame(msg: CastMessage): Buffer {
  const body = Buffer.concat([
    Buffer.from([0x08, 0x00]), // 1: protocol_version = CASTV2_1_0
    stringField(2, msg.sourceId),
    stringField(3, msg.destinationId),
    stringField(4, msg.namespace),
    Buffer.from([0x28, 0x00]), // 5: payload_type = STRING
    stringField(6, msg.payload),
  ]);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

/** Decode a message body (without the length prefix). Throws if malformed. */
export function decodeBody(body: Buffer): CastMessage {
  const msg: CastMessage = { sourceId: "", destinationId: "", namespace: "", payload: "" };
  let at = 0;

  function readVarint(): number {
    let result = 0;
    let factor = 1;
    for (let i = 0; i < 10; i++) {
      if (at >= body.length) throw new Error("truncated cast message");
      const byte = body[at++];
      result += (byte & 0x7f) * factor;
      if ((byte & 0x80) === 0) return result;
      factor *= 128;
    }
    throw new Error("malformed cast message");
  }

  while (at < body.length) {
    const tag = readVarint();
    const wireType = tag & 7;
    if (wireType === 0) {
      readVarint(); // protocol_version / payload_type: nothing we act on
      continue;
    }
    if (wireType !== 2 && wireType !== 1 && wireType !== 5) {
      throw new Error("malformed cast message");
    }
    const length = wireType === 2 ? readVarint() : wireType === 1 ? 8 : 4;
    if (at + length > body.length) throw new Error("truncated cast message");
    const data = body.subarray(at, at + length);
    at += length;
    if (wireType !== 2) continue;
    switch (tag >>> 3) {
      case 2:
        msg.sourceId = data.toString("utf8");
        break;
      case 3:
        msg.destinationId = data.toString("utf8");
        break;
      case 4:
        msg.namespace = data.toString("utf8");
        break;
      case 6:
        msg.payload = data.toString("utf8");
        break;
      // Anything else (binary payloads, newer fields) is of no use to us.
    }
  }
  return msg;
}

// ── Connection ──────────────────────────────────────────────────────────────

interface PendingRequest {
  resolve: (payload: CastPayload) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface CastConnectionEvents {
  /** Every JSON message that isn't a heartbeat, including request replies. */
  message: [msg: { namespace: string; sourceId: string; payload: CastPayload }];
  /** The socket is gone, for whatever reason. Emitted exactly once. */
  close: [];
}

/** One TLS connection to a device. Not reusable once closed. */
export class CastConnection extends EventEmitter<CastConnectionEvents> {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly pending = new Map<number, PendingRequest>();
  private readonly connectedTo = new Set<string>();
  private nextRequestId = 1;
  private lastDataAt = Date.now();
  private closed = false;
  private readonly heartbeat: NodeJS.Timeout;

  private constructor(private readonly socket: TLSSocket) {
    super();
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("close", () => this.close());
    socket.on("error", () => this.close());
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastDataAt > SILENCE_LIMIT_MS) this.close();
      else this.send(NS_HEARTBEAT, RECEIVER_ID, { type: "PING" });
    }, PING_INTERVAL_MS);
    this.heartbeat.unref();
    this.join(RECEIVER_ID);
  }

  static open(host: string, port = CAST_PORT): Promise<CastConnection> {
    return new Promise((resolve, reject) => {
      // Chromecasts present a certificate signed by a private Google CA for a
      // device-specific name, so there is nothing here for us to verify.
      const socket = tlsConnect({ host, port, rejectUnauthorized: false });
      const timer = setTimeout(
        () => socket.destroy(new Error("timed out connecting to the cast device")),
        CONNECT_TIMEOUT_MS,
      );
      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      socket.once("error", onError);
      socket.once("secureConnect", () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        const connection = new CastConnection(socket);
        socket.off("error", onError);
        resolve(connection);
      });
    });
  }

  /** When the device last sent anything, heartbeats included. */
  get lastHeardAt(): number {
    return this.lastDataAt;
  }

  /** Open a virtual connection to the device or to an app's transport id. */
  join(destinationId: string): void {
    if (this.connectedTo.has(destinationId)) return;
    this.connectedTo.add(destinationId);
    this.send(NS_CONNECTION, destinationId, { type: "CONNECT", origin: {} });
  }

  send(namespace: string, destinationId: string, payload: CastPayload): void {
    if (this.closed) return;
    this.socket.write(
      encodeFrame({
        sourceId: SENDER_ID,
        destinationId,
        namespace,
        payload: JSON.stringify(payload),
      }),
    );
  }

  /** Send a message and wait for the reply carrying the same request id. */
  request(
    namespace: string,
    destinationId: string,
    payload: CastPayload,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<CastPayload> {
    if (this.closed) return Promise.reject(new Error("cast device disconnected"));
    const requestId = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`cast device didn't answer ${payload.type}`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this.send(namespace, destinationId, { ...payload, requestId });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.socket.destroy();
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error("cast device disconnected"));
    }
    this.pending.clear();
    this.emit("close");
  }

  private onData(chunk: Buffer): void {
    this.lastDataAt = Date.now();
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length === 0 || length > MAX_FRAME_BYTES) {
        this.close();
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let message: CastMessage;
      try {
        message = decodeBody(body);
      } catch {
        this.close();
        return;
      }
      this.onMessage(message);
      if (this.closed) return; // a listener hung up
    }
  }

  private onMessage(msg: CastMessage): void {
    if (!msg.payload) return;
    let payload: CastPayload;
    try {
      payload = JSON.parse(msg.payload) as CastPayload;
    } catch {
      return; // a namespace we don't speak
    }
    if (!payload || typeof payload !== "object") return;

    if (msg.namespace === NS_HEARTBEAT) {
      if (payload.type === "PING") this.send(NS_HEARTBEAT, msg.sourceId, { type: "PONG" });
      return;
    }
    if (msg.namespace === NS_CONNECTION && payload.type === "CLOSE") {
      this.connectedTo.delete(msg.sourceId);
    }

    try {
      this.emit("message", { namespace: msg.namespace, sourceId: msg.sourceId, payload });
    } catch (err) {
      // We're in a socket callback: a throw here would end the whole server.
      console.error("[cast] error handling a message from the device:", err);
    }

    // Spontaneous broadcasts carry request id 0, which is never pending.
    const request = this.pending.get(payload.requestId ?? 0);
    if (request) {
      this.pending.delete(payload.requestId ?? 0);
      clearTimeout(request.timer);
      request.resolve(payload);
    }
  }
}
