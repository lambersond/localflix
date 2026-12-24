import { requireProfile } from "@/lib/chromecast/access";
import { findDevices } from "@/lib/chromecast/discovery";
import { lanAddress, mediaOrigin } from "@/lib/chromecast/network";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** TVs this server can cast to. `?refresh=1` looks again instead of using the cache. */
export async function GET(request: Request) {
  const profile = await requireProfile();
  if (profile instanceof Response) return profile;

  const lanHost = lanAddress(request);
  const refresh = new URL(request.url).searchParams.has("refresh");
  const devices = await findDevices(lanHost, refresh);
  return Response.json({
    devices,
    // Without this a TV couldn't load the video, and we don't know where to look.
    needsAddress: mediaOrigin(request) === null || (lanHost === null && devices.length === 0),
  });
}
