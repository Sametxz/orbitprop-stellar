import { shared } from "./share.ts";

/**
 * Where the site is published. A project with two addresses says which is the
 * right one in ORDEAL_ORIGIN; else Vercel tells its builds. A local run has no
 * address worth naming.
 */
export const ORIGIN = process.env.ORDEAL_ORIGIN || (process.env.VERCEL_PROJECT_PRODUCTION_URL && `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`);

/**
 * For the two root layouts: one address for each page, whatever host or query
 * it was opened with, and the picture for links to a page that has none of its
 * own. The picture is not a file in app/: that is above both layouts, where
 * Next does not know the address yet and takes the one Vercel picks.
 */
export const SITE = {
  ...(ORIGIN && { metadataBase: new URL(ORIGIN) }),
  alternates: { canonical: "./" },
  ...shared("home", "OrdealProp. A prop firm that can’t change its mind. Crypto trading challenges run by contracts on Stellar. Simulated trading, on testnet."),
};
