import { NextResponse, type NextRequest } from "next/server";
import networks from "../../config/networks.json";
import { policy } from "./lib/csp";

const name = process.env.ORDEAL_NETWORK as keyof typeof networks | undefined;
const used = name && networks[name] ? [networks[name]] : Object.values(networks);

/** Gives every page a content security policy with a fresh nonce; Next puts the nonce on its scripts. */
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = policy(used, nonce, process.env.NODE_ENV === "development");
  const headers = new Headers(request.headers);
  headers.set("content-security-policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", csp);
  return response;
}

// Everything but files that are no pages. Next.js reads this before the code
// runs, so the pictures' paths are written out; lib/csp.ts gives those a policy.
export const config = {
  matcher: ["/((?!_next/static/|landing/|icon\\.svg$|apple-icon\\.png$|opengraph-image\\.jpg$).*)"],
};
