import { getWatchMeta } from "@/db/queries";
import { canSee, requireProfile } from "@/lib/chromecast/access";
import { knownDevice } from "@/lib/chromecast/discovery";
import { mediaOrigin } from "@/lib/chromecast/network";
import { DeviceBusyError, liveSessionOn, startSession } from "@/lib/chromecast/session";
import { rulesForProfile } from "@/lib/content-rules";
import { parsePlayableId } from "@/lib/media";
import { tmdbImage } from "@/lib/tmdb-image";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function fail(status: number, error: string, extra: object = {}) {
  return Response.json({ error, ...extra }, { status });
}

/** Play a title on a TV: `{ deviceId, playableId, position, replace? }`. */
export async function POST(request: Request) {
  const profile = await requireProfile(request);
  if (profile instanceof Response) return profile;

  const body = (await request.json().catch(() => null)) as {
    deviceId?: unknown;
    playableId?: unknown;
    position?: unknown;
    replace?: unknown;
  } | null;
  const { deviceId, playableId, position } = body ?? {};
  if (typeof deviceId !== "string" || typeof playableId !== "string") {
    return fail(400, "Missing TV or title.");
  }

  // The TV itself streams without a profile, so this is where parental
  // controls are enforced for casting.
  const parsed = parsePlayableId(playableId);
  const meta = parsed && getWatchMeta(parsed, rulesForProfile(profile));
  if (!meta) return fail(404, "Title not found.");

  const device = knownDevice(deviceId);
  if (!device) return fail(404, "That TV isn't available any more. Search again.");

  const origin = mediaOrigin(request);
  if (!origin) return fail(409, "The server needs CAST_BASE_URL set to its LAN address.");

  const current = liveSessionOn(device.id);
  if (current && !canSee(profile, current)) return fail(423, `${device.name} is in use.`);

  const poster = tmdbImage(meta.posterPath);
  try {
    const session = await startSession(
      device,
      {
        playableId,
        profileId: profile.id,
        title: meta.title,
        contentType: meta.mimeType ?? "video/mp4",
        mediaUrl: new URL(`/api/stream/${playableId}`, origin).href,
        posterUrl: poster && new URL(poster, origin).href,
        position: typeof position === "number" && position > 0 ? position : 0,
      },
      body?.replace === true,
    );
    return Response.json({ session: session.view(profile.id) });
  } catch (err) {
    if (err instanceof DeviceBusyError) {
      return fail(409, `${device.name} is playing ${err.message}.`, { busy: true });
    }
    console.warn(`[cast] couldn't connect to ${device.name} (${device.id}):`, err);
    return fail(502, `Couldn't connect to ${device.name}. Check that it's on.`);
  }
}
