// What the pages may load and talk to. Guest and one-click keys live in the
// browser's storage, so no foreign script may run here: that is what keeps
// them. The page's own requests go only to the network's servers, but that
// would not hold a script that got in, which could still leave by a link.

interface Servers {
  rpcUrl: string;
  rpcFallbackUrls?: string[];
  horizonUrl?: string;
  friendbotUrl?: string;
}

/** For addresses that serve pictures, and "not found" where there is none: no script runs there at all. */
export const PICTURES = "default-src 'none'; img-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Paths under which only pictures are served. proxy.ts leaves them out, so that they come straight from the cache. */
export const PICTURE_PATHS = ["/landing/:path*", "/icon.svg", "/apple-icon.png", "/opengraph-image.jpg"];

export function policy(networks: Servers[], nonce: string, dev: boolean): string {
  const origins = networks.flatMap((n) => [n.rpcUrl, ...(n.rpcFallbackUrls ?? []), n.horizonUrl, n.friendbotUrl]).filter((u) => u !== undefined);
  const servers = [...new Set(origins.map((u) => new URL(u).origin))];
  return [
    "default-src 'self'",
    // React uses eval in development only.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    // Style attributes and the chart's own style element.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ${servers.join(" ")}${dev ? " ws:" : ""}`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
