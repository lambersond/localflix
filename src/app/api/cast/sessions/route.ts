import { requireProfile, visibleSessions } from "@/lib/chromecast/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What's playing on TVs, as far as this profile may know. Polled by the player. */
export async function GET() {
  const profile = await requireProfile();
  if (profile instanceof Response) return profile;
  return Response.json({ sessions: visibleSessions(profile) });
}
