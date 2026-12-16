// What the pages may load and talk to. Guest and one-click keys live in the
// browser's storage, so no foreign script may run here, and the page can send
// data only to the network's own servers.

interface Servers {
  rpcUrl: string;
  rpcFallbackUrls?: string[];
  horizonUrl?: string;
  friendbotUrl?: string;
}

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
