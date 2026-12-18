import { keptEvents } from "@/lib/config";

/** An account's number, as the contract counts them. */
const ACCOUNT = /^[1-9]\d{0,15}$/;

/** The transactions of an account with events that public RPCs forget after a week (scripts/keep-events.mjs). */
export async function GET(_: Request, { params }: { params: Promise<{ account: string }> }) {
  const { account } = await params;
  const kept = ACCOUNT.test(account) ? await keptEvents(BigInt(account)) : undefined;
  if (!kept) return new Response(null, { status: 404 });
  // They change only with a new version of the site.
  return Response.json(kept, { headers: { "Cache-Control": "public, max-age=300, s-maxage=86400" } });
}
