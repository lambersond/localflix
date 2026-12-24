import { canSee, requireProfile } from "@/lib/chromecast/access";
import { getSession, type CastAction } from "@/lib/chromecast/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS: ReadonlySet<unknown> = new Set<CastAction>(["play", "pause", "stop", "seekBy"]);

/** Control a TV: `{ sessionId, action, seconds? }`. */
export async function POST(request: Request) {
  const profile = await requireProfile(request);
  if (profile instanceof Response) return profile;

  const body = (await request.json().catch(() => null)) as {
    sessionId?: unknown;
    action?: unknown;
    seconds?: unknown;
  } | null;
  const { sessionId, action, seconds } = body ?? {};
  if (typeof sessionId !== "string" || !ACTIONS.has(action)) {
    return Response.json({ error: "Bad request." }, { status: 400 });
  }

  const session = getSession(sessionId);
  if (!session || !canSee(profile, session)) {
    return Response.json({ error: "That's no longer playing." }, { status: 404 });
  }

  try {
    if (session.isLive) {
      await session.control(
        action as CastAction,
        typeof seconds === "number" && Number.isFinite(seconds) ? seconds : 0,
      );
    }
    // Includes the final position, so "stop" can carry on watching on the phone.
    return Response.json({ session: session.view(profile.id) });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "The TV didn't respond." },
      { status: 502 },
    );
  }
}
