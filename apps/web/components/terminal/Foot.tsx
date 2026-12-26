"use client";

import Link from "next/link";
import { Fragment } from "react";
import { challengeAccounts } from "@ordealprop/sdk";
import { useSession } from "@/components/app/Session";
import { seriesOf } from "@/components/app/usePrices";
import { clock, dateTime, duration } from "@/lib/format";
import { ownFrom } from "@/lib/series";
import { contractList } from "@/lib/site";
import { STAGES } from "@/lib/standing";
import { useTerm } from "./useTerminal";

const MORE = [
  ["/rules", "Rules"],
  ["/verify", "Verify an account"],
  ["/status", "Status"],
  ["/terms", "Terms"],
  ["/risk", "Risk notice"],
  ["/privacy", "Privacy"],
] as const;

/**
 * Below the terminal, reached by scrolling: where its figures come from, how to
 * check them, and the contracts it runs on, with their addresses.
 */
export function Foot() {
  const { setup, live, prices, market } = useTerm();
  const { network, deployment } = useSession();
  const c = live.challenge;
  const { resolution, finality_lag: lag, oracle } = setup.info;
  const own = ownFrom(seriesOf(prices, market));
  const contracts = contractList(network, deployment);
  return (
    <footer className="t-foot">
      <section className="tb-about" aria-labelledby="t-foot-figures">
        <h2 id="t-foot-figures">Where these figures come from</h2>
        <p>
          {oracle === deployment.contracts.demo_oracle?.id
            ? `Prices come from a made-up series that is public in advance, one every ${duration(resolution)}.`
            : `Prices come from Reflector through the price adapter. Each is the average of the trades in the ${duration(resolution)} from its time on, and final ${duration(lag)} after it, so the price an order will get is in no trade made before it.`}{" "}
          Candles are drawn from these prices alone, the same ones that orders and loss limits are checked against, so a high or low on the chart is never a price the
          rules did not see. Times are in UTC.
          {own !== undefined && ` Candles before ${dateTime(own)} come from the price adapter this one replaced, which archived the same feed.`}
        </p>
        <p>
          The account is computed up to {clock(live.view.state.cursor)}. The price at which a limit would be hit assumes that the other markets stay where they are.
        </p>
        <p>
          <Link href={`/verify?account=${c.account}`}>Verify this account yourself</Link>
          {challengeAccounts(c)
            .filter((p) => p.account !== c.account)
            .map((p) => (
              <Fragment key={p.stage}>
                , or <Link href={`/verify?account=${p.account}`}>the one {STAGES[p.stage].toLowerCase()} ran on</Link>
              </Fragment>
            ))}
          .
        </p>
      </section>
      <section id="contracts" className="tb-contracts" aria-labelledby="t-foot-contracts">
        <h2 id="t-foot-contracts">Contracts on {network.name === "testnet" ? "Stellar testnet" : `the ${network.name} network`}</h2>
        <dl>
          {contracts.map((x) => (
            <div key={x.label}>
              <dt>{x.label}</dt>
              <dd className="mono">{x.href ? <a href={x.href}>{x.id}</a> : x.id}</dd>
            </div>
          ))}
        </dl>
      </section>
      <div className="tb-fine">
        <nav aria-label="More pages">
          {MORE.map(([href, name]) => (
            <Link key={href} href={href}>
              {name}
            </Link>
          ))}
        </nav>
        <p>
          OrdealProp is an evaluation of simulated trading on Stellar testnet. It is not a broker, takes no deposits and manages no funds. Test assets have no value.
          Rewards are paid by contract from a reserve set aside at purchase. OrdealProp is not affiliated with the Stellar Development Foundation, Circle or Reflector.
        </p>
      </div>
    </footer>
  );
}
