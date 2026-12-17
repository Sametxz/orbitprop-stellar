import type { Metadata, Viewport } from "next";
import { SessionProvider, WalletButton } from "@/components/app/Session";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteNav } from "@/components/SiteNav";
import { liveConfig } from "@/lib/config";
import { fonts } from "@/lib/fonts";
import { SITE } from "@/lib/origin";
import { contractList } from "@/lib/site";
import "../base.css";
import "./app.css";

export const metadata: Metadata = {
  ...SITE,
  title: { default: "OrbitProp", template: "%s | OrbitProp" },
  description: "Crypto prop-trading challenges run by contracts on Stellar testnet. Simulated trading; test assets have no value.",
};
export const viewport: Viewport = { themeColor: "#24424a" };

// The network and its contracts are read when a page is asked for, so a new
// deployment needs no rebuild.
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { network, deployment } = await liveConfig();
  return (
    <html lang="en" className={fonts}>
      <body className="on-dark">
        <a className="skip" href="#main">
          Skip to content
        </a>
        <SessionProvider network={network} deployment={deployment}>
          <SiteNav>
            <WalletButton />
          </SiteNav>
          <main id="main" tabIndex={-1}>
            {children}
          </main>
        </SessionProvider>
        <SiteFooter network={network.name} contracts={contractList(network, deployment)} />
      </body>
    </html>
  );
}
