import { isPlayableVisible } from "@/db/queries";
import type { Profile } from "@/db/schema";
import { rulesForProfile } from "@/lib/content-rules";
import { getActiveProfile } from "@/lib/profile";

import { listSessions, type CastSession, type CastSessionView } from "./session";

/**
 * Whether a profile may see and control a session: anyone may, unless it's
 * playing something their parental controls hide.
 */
export function canSee(profile: Profile, session: CastSession): boolean {
  return isPlayableVisible(rulesForProfile(profile), session.playable);
}

/** The sessions a profile may see, as sent to its phone. Includes finished ones. */
export function visibleSessions(profile: Profile): CastSessionView[] {
  return listSessions()
    .filter((s) => canSee(profile, s))
    .map((s) => s.view(profile.id));
}

/**
 * The active profile for a cast API call, or the response refusing it.
 * Unlike browsing, a missing profile is an error: with no profile there are no
 * parental controls to check. Commands must be JSON, which a web page on
 * another site can't send here.
 */
export async function requireProfile(request?: Request): Promise<Profile | Response> {
  if (request && !request.headers.get("content-type")?.startsWith("application/json")) {
    return Response.json({ error: "Expected JSON." }, { status: 415 });
  }
  const profile = await getActiveProfile();
  return profile ?? Response.json({ error: "Choose a profile first." }, { status: 403 });
}
