import type { MetadataRoute } from "next";
import { ORIGIN } from "@/lib/origin";

const PAGES = ["/", "/plans", "/rules", "/how-it-works", "/verify", "/transparency", "/status", "/faq", "/terms", "/risk", "/privacy"];

export default function sitemap(): MetadataRoute.Sitemap {
  return ORIGIN ? PAGES.map((path) => ({ url: `${ORIGIN}${path}` })) : [];
}
