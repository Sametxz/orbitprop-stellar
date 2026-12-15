import { NextResponse, type NextRequest } from "next/server";
import networks from "../../config/networks.json";
import { policy } from "./lib/csp";

const name = process.env.ORBIT_NETWORK as keyof typeof networks | undefined;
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

export const config = {
  matcher: [
    {
      source: "/((?!_next/static|_next/image|landing/|icon.svg|opengraph-image).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
