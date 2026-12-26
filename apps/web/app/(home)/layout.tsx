import type { Metadata, Viewport } from "next";
import { fonts } from "@/lib/fonts";
import { SITE } from "@/lib/origin";
import "../base.css";
import "./landing.css";

export const metadata: Metadata = {
  ...SITE,
  title: "OrdealProp: a prop firm that can’t change its mind",
  description: "Crypto prop-trading challenges run by contracts on Stellar testnet. Simulated trading; test assets have no value.",
};
export const viewport: Viewport = { themeColor: "#24424a" };

// A root layout of its own: the landing page and the app load as separate
// documents, so the page's scripts and styles never meet the app's.
export default function HomeLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`js ${fonts}`} suppressHydrationWarning>
      <body className="on-dark">{children}</body>
    </html>
  );
}
