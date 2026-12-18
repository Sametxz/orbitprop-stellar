import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { replacedPrograms, type Network } from "@orbitprop/sdk";
import { Refresh } from "@/components/app/Refresh";
import { Contracts } from "@/components/app/Replaced";
import { TimeChart } from "@/components/app/TimeChart";
import { Figure, Head, Section, TxLink } from "@/components/app/ui";
import { readAllEvents } from "@/lib/all-events";
import { assetName } from "@/lib/catalog";
import { readBooks, readPlans } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { explorer } from "@/lib/explorer";
import { clock, dateTime, short, tokens } from "@/lib/format";
import { cheatProofs } from "@/lib/proofs";
import { shared } from "@/lib/share";
import { HOUR, bucketFor, dashboard, type Happening, type Rate } from "@/lib/transparency";

export const metadata: Metadata = {
  title: "Transparency",
  description: "Sales, evaluations, trades, funded accounts, rewards and the reserve behind them, read live from the contracts.",
  ...shared("transparency", "OrbitProp. Every sale, trade, reward and the reserve behind them, read live from the contracts."),
};

/** Seconds between two reads of the page while it is open. */
const EVERY = 30;
const SHOWN = 20;

const SECTIONS = [
  ["overview", "Overview"],
  ["activity", "Activity"],
  ["revenue", "Revenue"],
  ["evaluations", "Evaluations"],
  ["trading", "Trading"],
  ["funded", "Funded"],
  ["payouts", "Payouts"],
  ["reserve", "Reserve"],
  ["addresses", "Addresses"],
] as const;

/** Token units as a plain number, for charts. */
const num = (v: bigint) => Number(v) / 1e7;
const whole = (v: number) => tokens(BigInt(Math.round(v * 1e7)), 0);
const pct = (r: number | undefined) => (r === undefined ? "–" : `${Math.round(r * 1000) / 10}%`);

function ago(now: number, at: number): string {
  const s = Math.max(0, now - at);
  if (s < 60) return "just now";
  if (s < 3_600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3_600)} h ago`;
  const d = Math.floor(s / 86_400);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/** What a row of the feed says. */
function said(h: Happening, asset: string): ReactNode {
  const plan = h.plan ?? "a test plan";
  switch (h.kind) {
    case "purchase":
      return (
        <>
          Bought a <b>{plan}</b> challenge for {tokens(h.amount ?? 0n)} {asset}
        </>
      );
    case "phase":
      return (
        <>
          Passed phase 1 of a <b>{plan}</b> challenge
        </>
      );
    case "funded":
      return (
        <>
          Got funded on a <b>{plan}</b> challenge
        </>
      );
    case "failed":
      return (
        <>
          Broke a loss limit: the <b>{plan}</b> challenge ended
        </>
      );
    case "expired":
      return (
        <>
          A <b>{plan}</b> challenge ended unused
        </>
      );
    case "payout":
      return (
        <>
          Was paid <b>{tokens(h.amount ?? 0n)} {asset}</b> by the contract
        </>
      );
    case "open":
      return (
        <>
          Opened {h.long ? "a long" : "a short"} on <b>{h.market}</b>, {tokens(h.amount ?? 0n, 0)}
        </>
      );
    case "close":
      return (
        <>
          Closed {h.long ? "a long" : "a short"} on <b>{h.market}</b>,{" "}
          <span className={(h.realized ?? 0n) >= 0n ? "up" : "down"}>
            {(h.realized ?? 0n) >= 0n ? "+" : "−"}
            {tokens((h.realized ?? 0n) < 0n ? -(h.realized ?? 0n) : (h.realized ?? 0n))}
          </span>
        </>
      );
    case "vault-in":
      return <>The vault was funded with {tokens(h.amount ?? 0n, 0)} {asset}</>;
    case "vault-out":
      return <>{tokens(h.amount ?? 0n, 0)} {asset} was withdrawn from the vault’s free part</>;
  }
}

const MARK: Record<Happening["kind"], string> = {
  purchase: "$",
  phase: "✓",
  funded: "★",
  failed: "✕",
  expired: "–",
  payout: "↑",
  open: "+",
  close: "=",
  "vault-in": "↓",
  "vault-out": "↑",
};

function RateFigure({ label, rate, hint }: { label: string; rate: Rate; hint: string }) {
  return (
    <Figure label={label} hint={`${rate.passed} funded of ${rate.passed + rate.failed} decided, ${rate.inFlight} still in evaluation · ${hint}`}>
      {pct(rate.rate)}
    </Figure>
  );
}

function Address({ network, kind, id }: { network: Network; kind: "contract" | "account"; id: string }) {
  const href = explorer(network, kind, id);
  return href ? (
    <a className="mono" href={href}>
      {id}
    </a>
  ) : (
    <span className="mono">{id}</span>
  );
}

export default async function TransparencyPage() {
  const { network, deployment } = await liveConfig();
  const [plans, books, log] = await Promise.all([readPlans(network, deployment), readBooks(network, deployment), readAllEvents(network, deployment)]);
  const { challenges, vault, held, readAt } = books;
  const now = Math.max(readAt, log.time);
  const first = challenges.reduce((m, c) => Math.min(m, Number(c.joined_at)), now);
  const bucket = bucketFor(first, now);
  const hourly = bucket === HOUR;
  const d = dashboard({ now, challenges, vault, held, plans, events: log.events, complete: log.complete, bucket });
  const asset = assetName(deployment);
  const { venue, prop_challenge, reflector_adapter, demo_oracle } = deployment.contracts;
  const accountOf = new Map(challenges.map((c) => [c.id, c.account]));
  const by = hourly ? "hour" : "day";
  const real = plans.filter((p) => !p.demo).map((p) => p.name);
  const realRange = real.length > 1 ? `${real[0]} to ${real.at(-1)}` : (real[0] ?? "the plans");
  const cheats = cheatProofs();
  const replaced = replacedPrograms(deployment);
  const share = (v: bigint) => (held > 0n ? `${Number((v * 10_000n) / held) / 100}%` : "0%");
  const funded = challenges.filter((c) => c.funded_at > 0n).sort((a, b) => (a.funded_at > b.funded_at ? -1 : 1));

  return (
    <div className="dash">
      <Refresh secs={EVERY} />
      <Head title="Everything, as the chain has it.">
        <p className="lead">
          Every figure here is read from the contracts and their events, not from our records: sales, evaluations, trades, rewards and the reserve
          behind them. <span className="live">Live</span> Read at {clock(now)} (ledger {log.ledger.toLocaleString("en-US")}), and again every {EVERY}{" "}
          seconds while this page is open.
        </p>
      </Head>

      <nav className="tnav" aria-label="Sections">
        <div className="wrap">
          {SECTIONS.map(([id, name]) => (
            <a key={id} href={`#${id}`}>
              {name}
            </a>
          ))}
        </div>
      </nav>

      <Section tone="night" title="Overview." id="overview">
        <dl className="figures">
          <Figure label="Fees taken" hint={`${asset} · +${tokens(d.revenue.today, 0)} today, ${d.revenue.soldToday} sold`}>
            {tokens(d.revenue.total, 0)}
          </Figure>
          <Figure label="Rewards paid" hint={`${asset} · ${d.payouts.count} payouts to ${d.payouts.traders} traders`}>
            {tokens(d.payouts.total)}
          </Figure>
          <Figure label="Largest reward" hint={`average ${tokens(d.payouts.average)}`}>
            {tokens(d.payouts.largest)}
          </Figure>
          <Figure label="Time to pay" hint="the claim is the transfer, in one transaction">
            0 s
          </Figure>
          <Figure label="Traders" hint={`${d.traders.active} active in the last 30 days`}>
            {d.traders.all}
          </Figure>
          <Figure label="Funded traders" hint="passed an evaluation">
            {d.traders.funded}
          </Figure>
          <Figure label="Held by the contract" hint={`${asset} · ${tokens(d.reserve.reserved, 0)} set aside for traders`} tone={d.reserve.covered ? undefined : "bad"}>
            {tokens(d.reserve.held, 0)}
          </Figure>
          <Figure label="In evaluation" hint={`${d.capital.evaluations} accounts, simulated capital`}>
            {tokens(d.capital.evaluation, 0)}
          </Figure>
          <RateFigure label="Pass rate, real prices" rate={d.real} hint={realRange} />
          <RateFigure label="Pass rate, Sprint" rate={d.demo} hint="the demo on made-up prices" />
        </dl>
        <p className="soft small after">
          Test network, {asset}. Most of these challenges are our own tests: the figures show that the contracts count right, not what traders
          earn.
        </p>
      </Section>

      <Section tone="light" title="Activity." id="activity">
        <p className="lead">The latest {d.feed.length} things the contracts recorded, newest first. Each links to its transaction.</p>
        <div className="scroll">
          <table className="list feed">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">What</th>
                <th scope="col">Who</th>
                <th scope="col">Challenge</th>
                <th scope="col">On chain</th>
              </tr>
            </thead>
            <tbody>
              {d.feed.map((h) => (
                <tr key={h.id} data-kind={h.kind}>
                  <td className="nowrap" title={dateTime(h.at)}>
                    {ago(now, h.at)}
                  </td>
                  <th scope="row">
                    <i aria-hidden="true">{MARK[h.kind]}</i> {said(h, asset)}
                  </th>
                  <td>{h.trader ? <Link className="mono" href={`/trader/${h.trader}`}>{short(h.trader)}</Link> : <span className="soft">admin</span>}</td>
                  <td>
                    {h.challenge !== undefined ? (
                      <Link className="link inline" href={`/account/${h.account ?? accountOf.get(h.challenge) ?? ""}`}>
                        #{h.challenge.toString()}
                      </Link>
                    ) : (
                      ""
                    )}
                  </td>
                  <td>
                    <TxLink network={network} hash={h.tx} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section tone="night" title="Revenue." id="revenue">
        <p className="lead">
          Challenge fees, by the {by}, and their running total. A fee goes to the contract in the same transaction that opens the challenge.
        </p>
        <dl className="figures">
          <Figure label="All fees" hint={asset}>
            {tokens(d.revenue.total, 0)}
          </Figure>
          <Figure label="Last 7 days" hint={asset}>
            {tokens(d.revenue.week, 0)}
          </Figure>
          <Figure label="Challenges sold">{challenges.length}</Figure>
        </dl>
        <TimeChart
          points={d.days.map((x) => ({ at: x.day, bar: num(x.fees), line: num(x.totalFees) }))}
          hourly={hourly}
          bar={`Fees each ${by}`}
          line="All fees so far"
          format={whole}
          label={`Fees by the ${by}: ${tokens(d.revenue.total, 0)} ${asset} in all.`}
        />
        <div className="scroll">
          <table className="list">
            <thead>
              <tr>
                <th scope="col">Plan</th>
                <th scope="col" className="num">
                  Sold
                </th>
                <th scope="col" className="num">
                  Fees
                </th>
                <th scope="col" className="num">
                  Share
                </th>
              </tr>
            </thead>
            <tbody>
              {d.plans.map((p) => (
                <tr key={p.id}>
                  <th scope="row">{p.name}</th>
                  <td className="num">{p.sold}</td>
                  <td className="num">{tokens(p.fees, 0)}</td>
                  <td className="num">{pct(p.share)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section tone="light" title="Evaluations." id="evaluations">
        <p className="lead">
          Where every challenge sold stands now. The contract decides each one from the trader’s orders and the prices: there is no one else to
          ask.
        </p>
        <dl className="figures">
          <Figure label="In evaluation" hint="phase 1 and phase 2">
            {d.capital.evaluations}
          </Figure>
          <Figure label="Simulated capital in evaluation" hint={asset}>
            {tokens(d.capital.evaluation, 0)}
          </Figure>
          <RateFigure label="Pass rate, real prices" rate={d.real} hint={realRange} />
          <RateFigure label="Pass rate, Sprint" rate={d.demo} hint="made-up prices" />
        </dl>
        <TimeChart
          points={d.days.map((x) => ({ at: x.day, bar: x.sold, line: x.decided > 0 ? (x.everFunded / x.decided) * 100 : 0 }))}
          hourly={hourly}
          bar={`Sold each ${by}`}
          line="Pass rate so far, %"
          format={(v) => String(Math.round(v))}
          label={`Challenges sold by the ${by}, and the share of decided evaluations that were passed.`}
        />
        <div className="scroll">
          <table className="list">
            <thead>
              <tr>
                <th scope="col">Plan</th>
                <th scope="col" className="num">
                  Phase 1
                </th>
                <th scope="col" className="num">
                  Phase 2
                </th>
                <th scope="col" className="num">
                  Funded now
                </th>
                <th scope="col" className="num">
                  Ever funded
                </th>
                <th scope="col" className="num">
                  Failed
                </th>
                <th scope="col" className="num">
                  Expired
                </th>
                <th scope="col" className="num">
                  Pass rate
                </th>
              </tr>
            </thead>
            <tbody>
              {d.plans.map((p) => (
                <tr key={p.id}>
                  <th scope="row">{p.name}</th>
                  <td className="num">{p.inPhase1}</td>
                  <td className="num">{p.inPhase2}</td>
                  <td className="num">{p.funded}</td>
                  <td className="num">{p.everFunded}</td>
                  <td className="num">{p.failed}</td>
                  <td className="num">{p.expired}</td>
                  <td className="num">{pct(p.passRate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="soft small after">
          The pass rate is challenges funded over those funded plus those that ended before it; one that ends after funding counts as passed. One
          that breaks a loss limit counts as failed, and one left unused as expired, once that is recorded on chain, usually within minutes.
        </p>
      </Section>

      <Section tone="night" title="Trading." id="trading">
        <p className="lead">
          Every fill the venue recorded, on prices from the oracle named in the plan. Positions are simulated: no order goes to a market.
        </p>
        <dl className="figures">
          <Figure label="Fills" hint="opening and closing">
            {d.pnl.fills}
          </Figure>
          <Figure label="Volume" hint={`${asset}, notional`}>
            {tokens(d.pnl.volume, 0)}
          </Figure>
          <Figure label="Open long" hint={`${d.open.positions} positions open`}>
            {tokens(d.open.long, 0)}
          </Figure>
          <Figure label="Open short" hint={`net ${d.open.long >= d.open.short ? "long" : "short"} ${tokens(d.open.long >= d.open.short ? d.open.long - d.open.short : d.open.short - d.open.long, 0)}`}>
            {tokens(d.open.short, 0)}
          </Figure>
          <Figure label="Traders’ result" hint="closed trades, after fees" tone={d.pnl.total >= 0n ? "up" : "down"}>
            {d.pnl.total < 0n ? "−" : "+"}
            {tokens(d.pnl.total < 0n ? -d.pnl.total : d.pnl.total, 0)}
          </Figure>
        </dl>
        <TimeChart
          points={d.days.map((x) => ({ at: x.day, bar: num(x.volume), line: num(x.totalPnl) }))}
          hourly={hourly}
          bar={`Volume each ${by}`}
          line="Traders’ result so far"
          format={whole}
          label={`Volume by the ${by}, and all traders' result after fees: ${tokens(d.pnl.total, 0)}.`}
        />
        <div className="scroll">
          <table className="list">
            <thead>
              <tr>
                <th scope="col">Market</th>
                <th scope="col" className="num">
                  Fills
                </th>
                <th scope="col" className="num">
                  Volume
                </th>
                <th scope="col" className="num">
                  Share
                </th>
                <th scope="col" className="num">
                  Open long
                </th>
                <th scope="col" className="num">
                  Open short
                </th>
              </tr>
            </thead>
            <tbody>
              {d.markets.map((m) => (
                <tr key={m.market}>
                  <th scope="row">{m.market}</th>
                  <td className="num">{m.fills}</td>
                  <td className="num">{tokens(m.volume, 0)}</td>
                  <td className="num">{pct(m.share)}</td>
                  <td className="num">{tokens(m.long, 0)}</td>
                  <td className="num">{tokens(m.short, 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section tone="light" title="Funded." id="funded">
        <p className="lead">Challenges that passed their evaluation. Their reward is paid from what was set aside for them when they were sold.</p>
        <dl className="figures">
          <Figure label="Funded now">{d.capital.fundedNow}</Figure>
          <Figure label="Simulated capital funded" hint={asset}>
            {tokens(d.capital.funded, 0)}
          </Figure>
          <Figure label="Ever funded" hint={`${d.traders.funded} traders`}>
            {funded.length}
          </Figure>
        </dl>
        <TimeChart
          points={d.days.map((x) => ({ at: x.day, bar: x.funded, line: x.everFunded }))}
          hourly={hourly}
          bar={`Funded each ${by}`}
          line="Funded so far"
          format={(v) => String(Math.round(v))}
          label={`Challenges funded by the ${by}: ${funded.length} in all.`}
        />
        {funded.length > 0 && (
          <div className="scroll">
            <table className="list">
              <thead>
                <tr>
                  <th scope="col">Challenge</th>
                  <th scope="col">Trader</th>
                  <th scope="col">Plan</th>
                  <th scope="col">Funded</th>
                  <th scope="col" className="num">
                    Paid so far
                  </th>
                </tr>
              </thead>
              <tbody>
                {funded.slice(0, SHOWN).map((c) => (
                  <tr key={c.id.toString()}>
                    <th scope="row">
                      <Link className="link inline" href={`/account/${c.account}`}>
                        #{c.id.toString()}
                      </Link>
                    </th>
                    <td>
                      <Link className="mono" href={`/trader/${c.trader}`}>
                        {short(c.trader)}
                      </Link>
                    </td>
                    <td>{d.plans.find((p) => p.id === c.product)?.name ?? "Test plan"}</td>
                    <td>{dateTime(c.funded_at)}</td>
                    <td className="num">
                      {tokens(c.paid)} {asset}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section tone="night" title="Payouts." id="payouts">
        <p className="lead">
          The trader signs the claim and the contract pays in that same transaction. No one approves it, so there is no time to pay to report.
        </p>
        <dl className="figures">
          <Figure label="Paid in all" hint={asset}>
            {tokens(d.payouts.total)}
          </Figure>
          <Figure label="Payouts" hint={`${d.payouts.todayCount} today, ${tokens(d.payouts.today)} ${asset}`}>
            {d.payouts.count}
          </Figure>
          <Figure label="Average" hint={`largest ${tokens(d.payouts.largest)}`}>
            {tokens(d.payouts.average)}
          </Figure>
          <Figure label="Time to pay" hint="claim and transfer are one transaction">
            0 s
          </Figure>
        </dl>
        <TimeChart
          points={d.days.map((x) => ({ at: x.day, bar: num(x.paid), line: num(x.totalPaid) }))}
          hourly={hourly}
          bar={`Paid each ${by}`}
          line="Paid so far"
          format={(v) => String(Math.round(v * 100) / 100)}
          label={`Rewards paid by the ${by}: ${tokens(d.payouts.total)} ${asset} in all.`}
        />
        {d.payments.length === 0 ? (
          <p className="lead">No reward has been claimed from this contract yet.</p>
        ) : (
          <div className="scroll">
            <table className="list">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Trader</th>
                  <th scope="col">Plan</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                  <th scope="col">Transaction</th>
                  <th scope="col">
                    <span className="sr">Certificate</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.payments.slice(0, SHOWN).map((p) => (
                  <tr key={`${p.tx}:${p.challenge}`}>
                    <td className="nowrap">{dateTime(p.at)}</td>
                    <th scope="row">
                      <Link className="mono" href={`/trader/${p.trader}`}>
                        {short(p.trader)}
                      </Link>
                    </th>
                    <td>{p.plan}</td>
                    <td className="num">
                      {tokens(p.amount)} {asset}
                    </td>
                    <td>
                      <TxLink network={network} hash={p.tx} />
                    </td>
                    <td className="num">
                      <Link className="link inline" href={`/certificate/${p.challenge}`}>
                        Certificate
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {d.payments.length > SHOWN && <p className="soft small after">The {SHOWN} most recent of {d.payments.length}.</p>}
          </div>
        )}
      </Section>

      <Section tone="light" title={d.reserve.covered ? "Proof of reserve: it holds more than it owes." : "Proof of reserve: it holds less than it owes."} id="reserve">
        <p className="lead">
          Each challenge’s maximum reward is set aside when it is sold, and the contract refuses a sale it cannot cover. What it holds is read from the{" "}
          {asset} token’s own ledger, not from the contract.
        </p>
        <div className="vault" role="img" aria-label={`Of ${tokens(held)} held, ${tokens(vault.reserved)} is set aside for traders.`}>
          <i style={{ width: share(vault.reserved) }} />
        </div>
        <dl className="figures">
          <Figure label="Held by the contract">{tokens(held)}</Figure>
          <Figure label="Set aside for traders" hint="the admin cannot withdraw it">
            {tokens(vault.reserved)}
          </Figure>
          <Figure label="Free" hint="backs new sales; the admin may withdraw it">
            {tokens(vault.free)}
          </Figure>
        </dl>
        <TimeChart
          points={d.days.map((x) => ({ at: x.day, line: num(x.held) }))}
          hourly={hourly}
          line="Held, by its events"
          format={whole}
          label={`What the contract held at the end of each ${by}, by adding up its events: ${tokens(held, 0)} ${asset} now.`}
        />
        {d.checks.length > 0 ? (
          <>
            <h3 className="t3 after">The events add up.</h3>
            <p>
              Every transfer in or out of the vault is an event: funding, fees, rewards and withdrawals. Added up from the deployment on, they must give
              what the contract and the token say now.
            </p>
            <div className="scroll">
              <table className="list checks">
                <thead>
                  <tr>
                    <th scope="col">Figure</th>
                    <th scope="col" className="num">
                      Sum of the events
                    </th>
                    <th scope="col" className="num">
                      The contract says
                    </th>
                    <th scope="col">
                      <span className="sr">Agree</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {d.checks.map((c) => (
                    <tr key={c.what}>
                      <th scope="row">{c.what}</th>
                      <td className="num">{tokens(c.events)}</td>
                      <td className="num">{tokens(c.contract)}</td>
                      <td>{c.events === c.contract ? "Same" : `Differs by ${tokens(c.contract - c.events)}${c.what.startsWith("Held") ? ": sent to the contract directly" : ""}`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p className="soft small after">Some ledgers since the deployment are neither kept nor held by the RPC any more, so the events are not added up here.</p>
        )}
      </Section>

      <Section tone="night" title="Addresses." id="addresses">
        <p className="lead">
          Everything above is read from these. None of the contracts can be changed: a fix is a new contract, listed below when there is one.
        </p>
        <div className="scroll">
          <table className="list addresses">
            <thead>
              <tr>
                <th scope="col">What</th>
                <th scope="col">Role</th>
                <th scope="col">Address</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Challenge program</th>
                <td>Sells challenges, holds the vault, pays rewards</td>
                <td>
                  <Address network={network} kind="contract" id={prop_challenge.id} />
                </td>
              </tr>
              <tr>
                <th scope="row">Venue</th>
                <td>Accounts, orders, fills and loss limits</td>
                <td>
                  <Address network={network} kind="contract" id={venue.id} />
                </td>
              </tr>
              {reflector_adapter && (
                <tr>
                  <th scope="row">Reflector price archive</th>
                  <td>Real prices for {realRange}, kept for good</td>
                  <td>
                    <Address network={network} kind="contract" id={reflector_adapter.id} />
                  </td>
                </tr>
              )}
              {demo_oracle && (
                <tr>
                  <th scope="row">Sprint price series</th>
                  <td>Made-up prices for the demo, sealed</td>
                  <td>
                    <Address network={network} kind="contract" id={demo_oracle.id} />
                  </td>
                </tr>
              )}
              {prop_challenge.token && (
                <tr>
                  <th scope="row">{asset} token</th>
                  <td>What fees and rewards are paid in</td>
                  <td>
                    <Address network={network} kind="contract" id={prop_challenge.token} />
                  </td>
                </tr>
              )}
              {deployment.keeper && (
                <tr>
                  <th scope="row">Keeper</th>
                  <td>Pays for the transactions that write ticks and fills; anyone may send them</td>
                  <td>
                    <Address network={network} kind="account" id={deployment.keeper} />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {replaced.length > 0 && (
          <>
            <h3 className="t3 after">Contracts before these.</h3>
            <p>
              Those they replaced sell nothing any more. Challenges bought there go on by the rules they were sold with, and what was set aside for them
              stays there. The figures above leave them out. Newest first: <Contracts network={network} ids={replaced} />
            </p>
          </>
        )}
        <p className="after">
          <Link className="link" href="/verify">
            Check the contracts and any account yourself
          </Link>
        </p>
      </Section>

      {cheats && (
        <Section tone="light" title="How we tried to cheat." id="attempts">
          <p className="lead">
            Transactions sent to the live testnet contracts on {dateTime(Date.parse(cheats.proofs.ranAt) / 1000)}, with fresh keys. What is not a caller’s
            to do, the contracts refused.
          </p>
          <div className="scroll">
            <table className="list attempts">
              <thead>
                <tr>
                  <th scope="col">Who tried what</th>
                  <th scope="col">Answer</th>
                  <th scope="col">On chain</th>
                </tr>
              </thead>
              <tbody>
                {cheats.proofs.attempts.map((a) => (
                  <tr key={a.id}>
                    <th scope="row">
                      <b>{a.who}</b> {a.tried}
                    </th>
                    <td>
                      {a.allowed ? "Allowed" : "Refused"}
                      <span>{a.outcome}</span>
                    </td>
                    <td>
                      <TxLink network={cheats.network} hash={a.tx} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}
    </div>
  );
}
