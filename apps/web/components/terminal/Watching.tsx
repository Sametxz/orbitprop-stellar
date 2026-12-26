"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { lifetimeCap } from "@ordealprop/sdk";
import { useSession } from "@/components/app/Session";
import { percent } from "@/lib/catalog";
import { dateTime, short, signed, tokens } from "@/lib/format";
import { toneOf } from "./ui";
import { useTerm } from "./useTerminal";

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div>
      <dt>{k}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** Whose challenge this is, why nothing can be sent from here, and what the reader can do instead. Also the phone's Account view. */
export function WatchingBody() {
  const { live, product, asset, name, a } = useTerm();
  const { connection, ready, openWallet } = useSession();
  const c = live.challenge;
  const { limits, rules } = product;
  const trades = a.history.h?.trades;
  // Only the trades whose events the RPC still has: about a week of them.
  const week = a.history.h?.complete === false ? " in the last week" : "";
  const net = trades?.reduce((sum, x) => sum + x.realized - x.fees, 0n) ?? 0n;
  const wins = trades?.filter((x) => x.realized - x.fees > 0n).length ?? 0;
  const verify = `/verify?account=${c.account}`;
  return (
    <>
      <p className="tb-lead">
        <b>
          You are watching{" "}
          <Link href={`/trader/${c.trader}`} title="The trader’s public record">
            {short(c.trader)}
          </Link>
        </b>
      </p>
      <p>Only the wallet that bought this challenge can order here. You can read everything the contract has written about it, and check it yourself.</p>
      {connection ? (
        <Link className="tb-btn go" href={verify}>
          Verify this account
        </Link>
      ) : (
        <>
          <button type="button" className="tb-btn go" aria-disabled={!ready || undefined} onClick={() => ready && openWallet()}>
            Connect wallet
          </button>
          <p className="dim">If it is yours, connect the wallet that bought it.</p>
          <Link className="tb-link" href={verify}>
            Verify this account
          </Link>
        </>
      )}
      <dl className="tb-lines">
        <Row k="Plan">
          {name}, {tokens(limits.start)} simulated USD
        </Row>
        <Row k="Bought">{dateTime(c.joined_at)}</Row>
        {trades && (
          <Row k="Closed trades">
            {trades.length === 0 ? `None${week || " yet"}` : `${trades.length}${week}, ${wins} won`}
          </Row>
        )}
        {trades && trades.length > 0 && (
          // Their own fees in and out; the entry fees of what is still open are not in it.
          <Row k="Closed trades’ result">
            <span className={toneOf(net)}>{signed(net)}</span>
          </Row>
        )}
      </dl>
      <dl className="tb-lines tb-plan" aria-label="The plan’s rules">
        <Row k="Targets">
          +{percent(rules.p1_bps)}, then +{percent(rules.p2_bps)}
        </Row>
        <Row k="Daily loss limit">{percent(limits.daily_bps)} below the balance at 00:00 UTC</Row>
        <Row k="Max loss">{percent(limits.trail_bps)} below the start, then up with the highest balance, never above the start</Row>
        <Row k="Fee">{percent(limits.fee_ppm / 100)} at each fill</Row>
        <Row k="Reward">
          {percent(rules.split_bps)} of the funded account’s profit above the first {percent(rules.buffer_bps)}
        </Row>
        <Row k="Payouts">
          once its balance has reached +{percent(limits.trail_bps)}; at most {tokens(lifetimeCap(product))} {asset} in all
        </Row>
      </dl>
      <Link className="tb-btn plain" href="/plans">
        Your own {name} costs {tokens(product.fee)} {asset}
      </Link>
    </>
  );
}

/** In place of the order form, for a reader who does not own the account. */
export function Watching() {
  return (
    <section className="t-watching panel" aria-label="Whose account this is">
      <WatchingBody />
    </section>
  );
}
