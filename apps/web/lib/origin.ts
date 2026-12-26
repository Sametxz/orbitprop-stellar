/**
 * Where the site is published. A project with two addresses says which is the
 * right one in ORDEAL_ORIGIN; else Vercel tells its builds. A local run has no
 * address worth naming.
 */
export const ORIGIN = process.env.ORDEAL_ORIGIN || (process.env.VERCEL_PROJECT_PRODUCTION_URL && `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`);

/** For the two root layouts: one address for each page, whatever host or query it was opened with. */
export const SITE = { ...(ORIGIN && { metadataBase: new URL(ORIGIN) }), alternates: { canonical: "./" } };
