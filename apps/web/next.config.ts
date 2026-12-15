import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const config: NextConfig = {
  // The monorepo root, so Turbopack resolves workspace packages from it.
  turbopack: { root },
  // The landing page and the app have a root layout each, so unknown
  // addresses get a page of their own (app/global-not-found.tsx).
  experimental: { globalNotFound: true },
  // The server reads config/ and deployments/ at request time (lib/config.ts);
  // hosted builds must ship those files next to the traced server code.
  outputFileTracingRoot: root,
  outputFileTracingIncludes: { "/*": ["../../config/*.json", "../../deployments/*.json"] },
  // Type checking runs in `pnpm lint` (tsc), not inside next build.
  typescript: { ignoreBuildErrors: true },
};

export default config;
