import type { MetadataRoute } from "next";
import { ORIGIN } from "@/lib/origin";

/** Everything may be read; pages that are of no use in a search say so themselves. */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", allow: "/" }, ...(ORIGIN && { sitemap: `${ORIGIN}/sitemap.xml` }) };
}
