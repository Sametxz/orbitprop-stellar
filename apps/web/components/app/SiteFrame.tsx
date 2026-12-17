import type { ReactNode } from "react";
import { liveConfig } from "@/lib/config";
import { contractList } from "@/lib/site";
import { SiteFooter } from "../SiteFooter";
import { SiteNav } from "../SiteNav";
import { WalletButton } from "./Session";

/** What stands around a page of the site: the bar with the wallet, and the contracts it runs on. */
export async function SiteFrame({ children }: { children: ReactNode }) {
  const { network, deployment } = await liveConfig();
  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <SiteNav>
        <WalletButton />
      </SiteNav>
      <main id="main" tabIndex={-1}>
        {children}
      </main>
      <SiteFooter network={network.name} contracts={contractList(network, deployment)} />
    </>
  );
}
