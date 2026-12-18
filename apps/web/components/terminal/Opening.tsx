"use client";

import { WalletButton } from "@/components/app/Session";
import { displayName } from "@/lib/catalog";
import { SiteMenu } from "./TopBar";
import type { Opened } from "./useTerminal";

/**
 * While the account is read, and when reading it fails: the terminal's frame
 * with its panels empty, and one line where the chart will be.
 */
export function Opening({ product, a, id }: Omit<Opened, "base">) {
  const name = `${displayName(product.name)} #${id.toString()}`;
  return (
    <div className="term t-opening" data-view="chart">
      <div className="t-app">
        <header className="t-top panel">
          <SiteMenu />
          <p className="tb-acct tb-static">
            <span className="tb-who">
              <b>{displayName(product.name)}</b> <span className="dim">#{id.toString()}</span>
            </span>
          </p>
          <span className="tb-grow" />
          <div className="tb-wallet">
            <WalletButton />
          </div>
        </header>
        <main className="t-desk">
          <section className="t-chart panel" aria-busy={!a.loadError}>
            {a.loadError ? (
              <p className="tb-wait" role="alert">
                <span>
                  {name} could not be read. <span className="soft">{a.loadError}</span>
                </span>
              </p>
            ) : (
              <p className="tb-wait" role="status">
                Reading {name} from the chain…
              </p>
            )}
          </section>
          <section className="t-books panel" aria-hidden="true" />
          <aside className="t-dock" aria-hidden="true">
            <div className="panel tb-blank" />
          </aside>
        </main>
        <div className="t-status panel" aria-hidden="true" />
        <nav className="t-views" aria-hidden="true" />
      </div>
    </div>
  );
}
