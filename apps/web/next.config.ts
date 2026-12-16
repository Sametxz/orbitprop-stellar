import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";
import { PICTURES, PICTURE_PATHS } from "./lib/csp";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const config: NextConfig = {
  // The monorepo root, so Turbopack resolves workspace packages from it.
  turbopack: { root },
  // The landing page and the app have a root layout each, so unknown
  // addresses get a page of their own (app/global-not-found.tsx).
  experimental: { globalNotFound: true },
  // No page resizes pictures on the server, so nobody else can make it do so.
  images: { unoptimized: true },
  poweredByHeader: false,
  // The server reads config/ and deployments/ at request time (lib/config.ts);
  // hosted builds must ship those files next to the traced server code.
  outputFileTracingRoot: root,
  outputFileTracingIncludes: { "/*": ["../../config/*.json", "../../deployments/*.json"] },
  // Pages get their content security policy per request, in proxy.ts.
  headers: async () => [
    {
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        // A page that opened this one keeps no hold of it. Wallets that sign in a window of their own still can.
        { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      ],
    },
    ...PICTURE_PATHS.map((source) => ({ source, headers: [{ key: "Content-Security-Policy", value: PICTURES }] })),
  ],
  // Type checking runs in `pnpm lint` (tsc), not inside next build.
  typescript: { ignoreBuildErrors: true },
};

export default config;
