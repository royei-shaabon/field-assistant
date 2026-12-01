import { forbidden, isAdmin } from "@/lib/server/admin-auth";
import { currentEnvId } from "@/lib/server/env";
import { allow, clientKey, LIMITS, tooLarge, tooMany } from "@/lib/server/rate-limit";
import { storeVideo } from "@/lib/server/store-video";
import { youtubeLink } from "@/lib/video/gemini";

// A video by its YouTube link: the provider's model watches it there and writes it down. A video
// file comes through the ordinary upload (in parts) instead.
export async function POST(request: Request, { params }: { params: Promise<{ kbId: string }> }) {
  if (!(await isAdmin())) return forbidden();
  if (!allow(`video:${clientKey(request)}`, LIMITS.video)) return tooMany();
  if (tooLarge(request, 2000)) return Response.json({ error: "too large" }, { status: 413 });
  const { kbId } = await params;
  const body = (await request.json().catch(() => null)) as { link?: unknown; name?: unknown; origin?: unknown } | null;
  const link = youtubeLink(body?.link);
  if (!link) return Response.json({ error: "link" }, { status: 400 });
  return storeVideo({ envId: await currentEnvId(), kbId, link, origin: body?.origin === "manufacturer" ? "manufacturer" : "customer", given: typeof body?.name === "string" ? body.name : "" });
}
