import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { connect } from "node:net";

import { isPrivateIPv4 } from "./network";

/**
 * Finds Chromecasts by checking each address on the home network for one.
 *
 * The usual way is mDNS, but multicast doesn't reach a container on Docker's
 * default bridge network, while ordinary outgoing connections do. So this works
 * with a stock compose file. It only runs when someone opens the TV picker.
 */

export interface CastDevice {
  /** The device's LAN address; also how the picker refers to it. */
  id: string;
  name: string;
}

const CAST_PORT = 8009;
/** Long enough for a second try when Wi-Fi drops the first packet (that's 1 s). */
const PROBE_TIMEOUT_MS = 2_500;
const INFO_TIMEOUT_MS = 2_000;
const CACHE_MS = 5 * 60_000;
/** Speakers are asked again after this, in case a TV now has that address. */
const SPEAKER_CACHE_MS = 24 * 60 * 60_000;

interface DiscoveryStore {
  known: Map<string, CastDevice>;
  /** Cast devices without a screen, and when they said so. */
  speakers: Map<string, number>;
  scans: Map<string, { at: number; result: Promise<CastDevice[]> }>;
}

const globalForCast = globalThis as unknown as { __castDiscovery?: DiscoveryStore };
const store = (globalForCast.__castDiscovery ??= {
  known: new Map(),
  speakers: new Map(),
  scans: new Map(),
});

/** Addresses from CAST_DEVICES, for TVs a scan can't find (e.g. another subnet). */
function configuredHosts(): string[] {
  return (process.env.CAST_DEVICES ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => {
      if (!h) return false;
      if (isPrivateIPv4(h)) return true;
      console.warn(`[cast] ignoring CAST_DEVICES entry "${h}" (expected a LAN IP address)`);
      return false;
    });
}

function isPortOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    // The error listener stays on: a reset after connecting would otherwise throw.
    const finish = (open: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(open);
    };
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish(true));
    socket.on("error", () => finish(false));
  });
}

interface DeviceInfo {
  name?: unknown;
  device_info?: { name?: unknown; capabilities?: { display_supported?: unknown } };
}

/** The device's own info page. Newer firmware may only serve it over HTTPS. */
function fetchInfo(host: string, secure: boolean): Promise<DeviceInfo> {
  const path = "/setup/eureka_info?params=name,device_info&options=detail";
  return new Promise((resolve, reject) => {
    const options = { host, path, signal: AbortSignal.timeout(INFO_TIMEOUT_MS) };
    const onResponse = (res: import("node:http").IncomingMessage) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 100_000) res.destroy(new Error("response too large"));
      });
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
          resolve(JSON.parse(body) as DeviceInfo);
        } catch (err) {
          reject(err);
        }
      });
    };
    const request = secure
      ? httpsGet({ ...options, port: 8443, rejectUnauthorized: false }, onResponse)
      : httpGet({ ...options, port: 8008 }, onResponse);
    request.on("error", reject);
  });
}

/** Identify a device by name. Null if it's a speaker, with no screen. */
async function describe(host: string, refresh: boolean): Promise<CastDevice | null> {
  // Some devices crash or stutter when asked repeatedly, so ask each one only
  // once. TVs are asked again on "Search again", in case it was renamed or two
  // of them swapped addresses.
  if (Date.now() - (store.speakers.get(host) ?? 0) < SPEAKER_CACHE_MS) return null;
  const fallbackName = `Cast device (${host})`;
  const known = store.known.get(host);
  if (known && known.name !== fallbackName && !refresh) return known;
  const info = await fetchInfo(host, false)
    .catch(() => fetchInfo(host, true))
    .catch(() => null); // it can still be cast to by address
  if (info?.device_info?.capabilities?.display_supported === false) {
    store.speakers.set(host, Date.now());
    store.known.delete(host);
    return null;
  }
  if (info) store.speakers.delete(host);
  else if (store.speakers.has(host)) return null; // no answer this time; still a speaker
  const name = [info?.device_info?.name, info?.name].find(
    (n): n is string => typeof n === "string" && n.trim() !== "",
  );
  return { id: host, name: name?.trim() ?? known?.name ?? fallbackName };
}

async function scan(lanHost: string | null, refresh: boolean): Promise<CastDevice[]> {
  const hosts = new Set(configuredHosts());
  if (lanHost) {
    const prefix = lanHost.slice(0, lanHost.lastIndexOf(".") + 1);
    for (let i = 1; i <= 254; i++) hosts.add(prefix + i);
  }

  const checked = await Promise.all(
    [...hosts].map(async (host) => {
      if (await isPortOpen(host, CAST_PORT)) return describe(host, refresh);
      store.speakers.delete(host); // gone, so the address may get reused
      return null;
    }),
  );
  const devices = checked.filter((d) => d !== null);
  devices.sort((a, b) => a.name.localeCompare(b.name));
  for (const device of devices) store.known.set(device.id, device);
  return devices;
}

/**
 * TVs on the same /24 network as `lanHost` (an IP this server is reached at),
 * plus any in CAST_DEVICES. Cached briefly; `refresh` forces a new look.
 */
export function findDevices(lanHost: string | null, refresh = false): Promise<CastDevice[]> {
  const subnet = lanHost && isPrivateIPv4(lanHost) ? lanHost : null;
  const key = subnet ? subnet.slice(0, subnet.lastIndexOf(".")) : "";
  const cached = store.scans.get(key);
  if (cached && !refresh && Date.now() - cached.at < CACHE_MS) return cached.result;
  const result = scan(subnet, refresh);
  store.scans.set(key, { at: Date.now(), result });
  void result.then((devices) => {
    // Don't remember "nothing found": the TV may just have been off.
    if (devices.length === 0) store.scans.delete(key);
  });
  return result;
}

/** A device a scan has already found. Anything else can't be connected to. */
export function knownDevice(id: string): CastDevice | null {
  return store.known.get(id) ?? null;
}
