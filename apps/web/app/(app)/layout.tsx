import type { Metadata, Viewport } from "next";
import { HealthProvider } from "@/components/app/Health";
import { SessionProvider } from "@/components/app/Session";
import { liveConfig } from "@/lib/config";
import { fonts } from "@/lib/fonts";
import { SITE } from "@/lib/origin";
import "../base.css";
import "./app.css";

export const metadata: Metadata = {
  ...SITE,
  title: { default: "OrdealProp", template: "%s | OrdealProp" },
  description: "Crypto prop-trading challenges run by contracts on Stellar testnet. Simulated trading; test assets have no value.",
};
export const viewport: Viewport = { themeColor: "#24424a" };

// The network and its contracts are read when a page is asked for, so a new
// deployment needs no rebuild.
export const dynamic = "force-dynamic";

/** The site's pages and the terminal have a frame each, and share the wallet: going from one to the other loads no new document. */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { network, deployment } = await liveConfig();
  return (
    <html lang="en" className={fonts}>
      <body className="on-dark">
        <SessionProvider network={network} deployment={deployment}>
          <HealthProvider>{children}</HealthProvider>
        </SessionProvider>
      </body>
    </html>
  );
}
