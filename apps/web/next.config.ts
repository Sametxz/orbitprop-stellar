import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const config: NextConfig = {
  // The monorepo root, so Turbopack resolves workspace packages from it.
  turbopack: { root },
  // Type checking runs in `pnpm lint` (tsc), not inside next build.
  typescript: { ignoreBuildErrors: true },
};

export default config;
