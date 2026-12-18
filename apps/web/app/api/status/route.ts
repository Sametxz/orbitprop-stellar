import { siteStatus } from "@/lib/health";
import { unread } from "@/lib/status";

// Read when it is asked for, not when the site is built.
export const dynamic = "force-dynamic";

/**
 * What /status shows, for programs: the site's own pages, the terminal, and
 * whoever watches from outside. With `?strict`, "bad" is an HTTP 503 too, for
 * whoever looks at nothing else.
 */
export async function GET(request: Request) {
  const status = (await siteStatus()) ?? unread();
  const strict = new URL(request.url).searchParams.has("strict");
  return Response.json(status, {
    status: strict && status.level === "bad" ? 503 : 200,
    // One answer for everybody who asks within 20 seconds.
    headers: { "Cache-Control": "public, max-age=0, s-maxage=20, stale-while-revalidate=40" },
  });
}
