import type { Metadata } from "next";

/** A page's own picture for shared links, from public/landing/share/. A page without one shows the home page's. */
export const shared = (name: string, alt: string): Pick<Metadata, "openGraph"> => ({
  openGraph: { images: [{ url: `/landing/share/${name}.jpg`, width: 1200, height: 630, alt }] },
});
