"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Stage, Status, boughtBefore, isOver, traderChallenges, type Bought, type TraderChallenge } from "@ordealprop/sdk";
import { assetName, displayName } from "@/lib/catalog";
import { errorText } from "@/lib/errors";
import { dateTime, day, short, signed, tokens } from "@/lib/format";
import { STAGES, endsSoon, standing } from "@/lib/standing";
import { OnReplaced } from "./Replaced";
import { HeldText, useHoldings, useSession } from "./Session";
import { Track } from "./Track";
import { Figure, Head } from "./ui";

const POLL_MS = 15_000;

/** The connected wallet's challenges, read from the chain. */
export function Dashboard() {
  const { network, deployment, connection, ready, openWallet } = useSession();
  const address = connection?.signer.address;
  const held = useHoldings();
  const [rows, setRows] = useState<TraderChallenge[]>();
  const [before, setBefore] = useState<Bought[]>([]);
  const [error, setError] = useState<string>();
  const asset = assetName(deployment);

  useEffect(() => {
    setRows(undefined);
    if (!address) return;
    let live = true;
    let running = false;
    const load = async () => {
      if (running || document.visibilityState !== "visible") return;
      running = true;
      try {
        const r = await traderChallenges(network, deployment, address);
        if (live) {
          setRows(r);
          setError(undefined);
        }
      } catch (e) {
        if (live) setError(errorText(e));
      } finally {
        running = false;
      }
    };
    void load();
    const t = setInterval(load, POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [network, deployment, address]);

  useEffect(() => {
    setBefore([]);
    if (!address) return;
    let live = true;
    // If it cannot be read, the page only says less.
    boughtBefore(network, deployment, address).then(
      (b) => live && setBefore(b),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [network, deployment, address]);

  if (!address && !ready) {
    return (
      <Head title="Your challenges.">
        <p className="lead">Looking for the wallet you used last…</p>
      </Head>
    );
  }
  if (!address) {
    return (
      <>
        <Head title="Your challenges.">
          <p className="lead">Connect the wallet you bought them with. There is no account to make: the contract knows your address.</p>
          <div className="row cta">
            <button type="button" className="btn" onClick={openWallet} disabled={!ready}>
              Connect a wallet
            </button>
            <Link className="link" href="/plans">
              See the plans
            </Link>
          </div>
        </Head>
      </>
    );
  }

  const open = rows?.filter((r) => !isOver(r.evaluation.stage)) ?? [];
  const ended = rows?.filter((r) => isOver(r.evaluation.stage)) ?? [];
  const paid = rows?.reduce((a, r) => a + r.challenge.paid, 0n) ?? 0n;
  const reserved = open.reduce((a, r) => a + r.challenge.reserved, 0n);
  return (
    <>
      <Head title="Your challenges." slim>
        <dl className="figures">
          <Figure label="Wallet" hint={held.value ? <HeldText h={held.value} /> : held.error}>
            {short(address)}
          </Figure>
          <Figure label="Open challenges">{rows ? open.length : "…"}</Figure>
          <Figure label="Reserved for you" hint={asset}>
            {rows ? tokens(reserved) : "…"}
          </Figure>
          <Figure label="Paid to you" hint={asset}>
            {rows ? tokens(paid) : "…"}
          </Figure>
        </dl>
      </Head>
      <section className="block on-dark">
        <div className="wrap">
          {error && (
            <p className="note bad" role="alert">
              {error}
            </p>
          )}
          {!rows && !error && <p className="soft">Reading your challenges from the chain…</p>}
          {rows?.length === 0 && (
            <div className="empty">
              <h2>{before.length > 0 ? "No challenge on the current contracts." : "No challenge yet."}</h2>
              <p className="lead">Pick a size, or try Sprint: a demo on made-up prices that takes minutes instead of weeks.</p>
              <div className="row">
                <Link className="btn" href="/plans">
                  See the plans
                </Link>
                <Link className="link" href="/checkout/sprint">
                  Try Sprint
                </Link>
              </div>
            </div>
          )}
          {open.length > 0 && (
            <ul className="challenges">
              {open.map((r) => (
                <OpenRow key={r.challenge.id.toString()} r={r} asset={asset} />
              ))}
            </ul>
          )}
          {ended.length > 0 && (
            <>
              <h2 className="t3 ended">Ended</h2>
              <div className="scroll">
                <table className="list">
                  <thead>
                    <tr>
                      <th scope="col">Challenge</th>
                      <th scope="col">Bought</th>
                      <th scope="col">Ended in</th>
                      <th scope="col" className="num">
                        Last balance
                      </th>
                      <th scope="col" className="num">
                        Paid to you
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {ended.map(({ challenge: c, product, evaluation, summary }) => (
                      <tr key={c.id.toString()}>
                        <th scope="row">
                          <Link href={`/account/${c.id}`}>
                            {displayName(product.product.name)} #{c.id.toString()}
                          </Link>
                        </th>
                        <td>{day(c.joined_at)}</td>
                        <td>
                          {c.funded_at > 0n ? "Funded stage" : "Evaluation"}, {evaluation.stage === Stage.Expired ? "unused" : "below a loss limit"}
                        </td>
                        <td className="num">{tokens(summary.balance)}</td>
                        <td className="num">{tokens(c.paid)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          <OnReplaced network={network} bought={before} />
          {rows && rows.length > 0 && (
            <div className="row after">
              <Link className="btn quiet" href="/plans">
                Start another challenge
              </Link>
              <Link className="link" href={`/trader/${address}`}>
                Your public record
              </Link>
            </div>
          )}
        </div>
      </section>
    </>
  );
}

function OpenRow({ r, asset }: { r: TraderChallenge; asset: string }) {
  const { challenge: c, product, evaluation, summary } = r;
  const s = standing(product.product, evaluation.stage, summary);
  const claimable = evaluation.metrics.find((m) => m.label === "claimable")?.value ?? 0n;
  const today = s.equity - summary.sod;
  const room = s.equity > s.floor ? s.equity - s.floor : 0n;
  const active = summary.status === Status.Active;
  const ends = active ? summary.expires_at : undefined;
  // All that was set aside for it is paid: it can be traded on, but earns nothing more.
  const done = evaluation.stage === Stage.Funded && c.reserved === 0n;
  const claimFrom = (c.last_claim_at > c.funded_at ? c.last_claim_at : c.funded_at) + product.product.rules.claim_gap_secs;
  const next = evaluation.actions.includes("claim")
    ? `Claim ${tokens(claimable)}`
    : evaluation.actions.includes("progress")
      ? evaluation.stage === Stage.Phase1
        ? "Move to phase 2"
        : "Open the funded account"
      : undefined;
  return (
    <li>
      <div className="who">
        <h2>{displayName(product.product.name)}</h2>
        <p>
          {STAGES[evaluation.stage]} <span className="soft">#{c.id.toString()}</span>
          <br />
          <span className="soft small">bought {day(c.joined_at)}</span>
        </p>
      </div>
      <dl className="figures tight">
        <Figure label="Equity">{tokens(s.equity)}</Figure>
        <Figure label="Today" tone={today < 0n ? "down" : today > 0n ? "up" : undefined}>
          {signed(today)}
        </Figure>
        <Figure
          label="Room above the loss floor"
          hint={s.daily > s.maxLoss ? "today’s limit, new at 00:00 UTC" : "max loss"}
          tone={room < s.start / 100n ? "bad" : undefined}
        >
          {tokens(room)}
        </Figure>
        {done ? (
          <Figure label={`Paid, ${asset}`}>{tokens(c.paid)}</Figure>
        ) : s.target !== undefined ? (
          <Figure label={`Left to ${s.targetName === "Payouts open" ? "open payouts" : "the target"}`}>
            {s.target > s.balance ? tokens(s.target - s.balance) : "0"}
          </Figure>
        ) : (
          <Figure label={`Earned, ${asset}`}>{tokens(claimable)}</Figure>
        )}
        <Figure label="Open positions">{summary.positions}</Figure>
      </dl>
      <div className="go">
        <Link className={next ? "btn" : "btn quiet"} href={`/account/${c.id}`}>
          {next ?? (active && !done ? "Trade" : "See the account")}
        </Link>
        {c.funded_at > 0n && (
          <Link className="link" href={`/certificate/${c.id}`}>
            Certificate
          </Link>
        )}
      </div>
      <Track product={product.product} s={s} />
      {claimable > 0n && !next && (
        <p className="soft small wide">
          {tokens(claimable)} {asset} earned so far. You can claim {Number(claimFrom) * 1000 > Date.now() && `from ${dateTime(claimFrom)} on, `}
          once payouts are open and every position and order is closed.
        </p>
      )}
      {done && (
        <p className="soft small wide">
          It has paid its maximum of {tokens(c.paid)} {asset}. You can trade on, but it pays nothing more.
        </p>
      )}
      {endsSoon(ends, product.product.limits.idle_secs, Date.now() / 1000) && (
        <p className="small wide">Ends on {dateTime(ends)} unless you place or cancel an order before.</p>
      )}
    </li>
  );
}
