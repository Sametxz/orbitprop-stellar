import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { replacedPrograms, type Network } from "@ordealprop/sdk";
import { Refresh } from "@/components/app/Refresh";
import { Contracts } from "@/components/app/Replaced";
import { SectionNav } from "@/components/app/SectionNav";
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
import { HOUR, bucketFor, dashboard, type Funnel, type Happening, type Rate } from "@/lib/transparency";

export const metadata: Metadata = {
  title: "Transparency",
  description: "Sales, evaluations, trades, funded accounts, rewards and the reserve behind them, read live from the contracts.",
  ...shared("transparency", "OrdealProp. Every sale, trade, reward and the reserve behind them, read live from the contracts."),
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
/** A true minus sign, as in the figures. */
const minus = (s: string) => s.replace(/^-/, "−");
const whole = (v: number) => minus(tokens(BigInt(Math.round(v * 1e7)), 0));
const cents = (v: number) => minus(tokens(BigInt(Math.round(v * 1e7))));
const count = (v: number) => String(Math.round(v));
const pct = (r: number | undefined) => (r === undefined ? "–" : `${Math.round(r * 1000) / 10}%`);
const signed = (v: bigint, dp = 2) => `${v < 0n ? "−" : "+"}${tokens(v < 0n ? -v : v, dp)}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function ago(now: number, at: number): string {
  const s = Math.max(0, now - at);
  if (s < 60) return "just now";
  if (s < 3_600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3_600)} h ago`;
  return `${plural(Math.floor(s / 86_400), "day")} ago`;
}

/** "5 min", "2 h 10 min", "3 days". */
function span(secs: number): string {
  const s = Math.round(secs);
  if (s < 90) return `${s} s`;
  if (s < 3_600) return `${Math.round(s / 60)} min`;
  if (s < 86_400) return `${Math.floor(s / 3_600)} h ${Math.round((s % 3_600) / 60)} min`;
  return plural(Math.round(s / 86_400), "day");
}

/** What a row of the feed says. */
function said(h: Happening, asset: string): ReactNode {
  const plan = <b>{h.plan ?? "test plan"}</b>;
  switch (h.kind) {
    case "purchase":
      return (
        <>
          Bought a {plan} challenge for {tokens(h.amount ?? 0n)} {asset}
        </>
      );
    case "phase":
      return <>Passed phase 1 of a {plan} challenge</>;
    case "funded":
      return <>Passed the evaluation: a {plan} challenge is funded</>;
    case "failed":
      return <>Broke a loss limit: the {plan} challenge ended</>;
    case "expired":
      return <>A {plan} challenge ended unused</>;
    case "payout":
      return (
        <>
          The contract paid{" "}
          <b>
            {tokens(h.amount ?? 0n)} {asset}
          </b>{" "}
          on a {plan} challenge
        </>
      );
    case "vault-in":
      return (
        <>
          The vault was funded with {tokens(h.amount ?? 0n, 0)} {asset}
        </>
      );
    case "vault-out":
      return (
        <>
          {tokens(h.amount ?? 0n, 0)} {asset} was withdrawn from the vault’s free part
        </>
      );
    case "open":
      return (
        <>
          Opened a {tokens(h.amount ?? 0n, 0)} {h.long ? "long" : "short"} on <b>{h.market}</b>
        </>
      );
    case "close":
      return (
        <>
          Closed a {h.long ? "long" : "short"} on <b>{h.market}</b>:{" "}
          <span className={(h.realized ?? 0n) >= 0n ? "up" : "down"}>{signed(h.realized ?? 0n)}</span> after fees
        </>
      );
  }
}

const MARK: Record<Happening["kind"], string> = {
  purchase: "$",
  phase: "✓",
  funded: "★",
  failed: "✕",
  expired: "○",
  payout: "↗",
  "vault-in": "↓",
  "vault-out": "↑",
  open: "+",
  close: "■",
};

function RateFigure({ label, rate, hint }: { label: string; rate: Rate; hint: string }) {
  if (rate.rate === undefined) {
    return (
      <Figure label={label} hint={`${rate.inFlight} in evaluation · ${hint}`}>
        <small>None decided yet</small>
      </Figure>
    );
  }
  return (
    <Figure label={label} hint={`${rate.passed} funded of ${rate.passed + rate.failed} decided, ${rate.inFlight} in evaluation · ${hint}`}>
      {pct(rate.rate)}
    </Figure>
  );
}

/** How far the challenges sold got, as bars against the number sold. */
function FunnelBars({ title, f, note }: { title: string; f: Funnel; note: string }) {
  const steps: [string, number][] = [
    ["Sold", f.sold],
    ["Passed phase 1", f.phase1],
    ["Funded", f.funded],
    ["Paid a reward", f.paid],
  ];
  return (
    <div className="funnel">
      <h3 className="t3">{title}</h3>
      <p className="soft small">{note}</p>
      <ol>
        {steps.map(([what, n]) => (
          <li key={what}>
            <span>{what}</span>
            <b>{n}</b>
            <i aria-hidden="true">
              <i style={{ width: f.sold > 0 ? `${(n / f.sold) * 100}%` : "0%" }} />
            </i>
          </li>
        ))}
      </ol>
      <p className="soft small">
        {plural(f.failed, "challenge")} broke a loss limit, {f.expired} ended unused.
      </p>
    </div>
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

/** A table that scrolls sideways on its own, reachable by keyboard. */
function Scroll({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="scroll" tabIndex={0} role="region" aria-label={label}>
      {children}
    </div>
  );
}

const Trader = ({ id }: { id: string }) => (
  <Link className="mono" href={`/trader/${id}`}>
    <span className="sr">Trader </span>
    {short(id)}
  </Link>
);

const ChallengeLink = ({ id, account }: { id: bigint; account?: bigint }) => (
  <Link className="link inline" href={`/account/${account ?? ""}`}>
    <span className="sr">Challenge </span>#{id.toString()}
  </Link>
);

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
  const sprint = plans.find((p) => p.demo)?.name ?? "Sprint";
  const cheats = cheatProofs();
  const replaced = replacedPrograms(deployment);
  const sections = cheats ? [...SECTIONS, ["attempts", "Cheat attempts"] as const] : SECTIONS;
  const funded = challenges.filter((c) => c.funded_at > 0n).sort((a, b) => (a.funded_at > b.funded_at ? -1 : 1));
  const reservedShare = held > 0n ? Number((vault.reserved * 10_000n) / held) / 100 : 0;
  const nameOf = (product: number) => d.plans.find((p) => p.id === product)?.name ?? "Test plan";
  const demoOf = (product: number) => d.plans.find((p) => p.id === product)?.demo ?? false;

  // What the figures rest on, said once at the top.
  const paidDemo = d.payments.filter((p) => p.demo).length;
  const honest =
    d.rates.real.passed + d.rates.real.failed === 0
      ? `Every funded challenge and every reward so far is on ${sprint}, the demo on made-up prices; no challenge on real prices has been decided yet.`
      : `${plural(d.traders.funded.demo, "trader")} got funded on ${sprint}, the demo on made-up prices, and ${d.traders.funded.real} on real prices; ${paidDemo} of ${plural(d.payments.length, "reward")} were on ${sprint}.`;

  const lead = (
    <>
      Read at <time dateTime={new Date(now * 1000).toISOString()}>{clock(now)}</time>, ledger {log.ledger.toLocaleString("en-US")}, again every {EVERY}{" "}
      seconds.
    </>
  );

  return (
    <div className="dash">
      <Head title="Everything, as the chain has it.">
        <p className="lead">
          Every figure here is read from the contracts and their events, not from our records: sales, evaluations, trades, rewards and the reserve
          behind them.
        </p>
        <Refresh secs={EVERY}>
          <span>{lead}</span>
        </Refresh>
      </Head>

      <SectionNav sections={sections} label="Sections" />

      <Section tone="night" title="Overview." id="overview">
        <p className="lead">
          A test network with test {asset.replace(/^test /, "")}, and most challenges are our own tests: the figures show that the contracts count
          right, not what traders earn. {honest}
        </p>
        <dl className="figures">
          <Figure label="Fees taken" hint={`${asset} · +${tokens(d.revenue.today, 0)} today, ${d.revenue.soldToday} sold`}>
            {tokens(d.revenue.total, 0)}
          </Figure>
          <Figure label="Rewards paid" hint={`${asset} · ${plural(d.payouts.count, "payout")} to ${plural(d.payouts.traders, "trader")}`}>
            {tokens(d.payouts.total, 0)}
          </Figure>
          <Figure
            label="Held by the contract"
            hint={d.reserve.covers === undefined ? asset : `${asset} · ${d.reserve.covers.toLocaleString("en-US")}× what it could owe`}
            tone={d.reserve.covered ? undefined : "bad"}
          >
            {tokens(d.reserve.held, 0)}
          </Figure>
          <Figure label="In evaluation" hint={`${d.capital.recent} with an order in the last 24 h`}>
            {d.capital.evaluations}
          </Figure>
          <RateFigure label="Pass rate, real prices" rate={d.rates.real} hint={realRange} />
          <RateFigure label={`Pass rate, ${sprint}`} rate={d.rates.demo} hint="made-up prices" />
          <Figure label="Traders" hint={`${d.traders.boughtToday} bought today`}>
            {d.traders.all}
          </Figure>
          <Figure label="Funded traders" hint={`${d.traders.funded.demo} on ${sprint}, ${d.traders.funded.real} on real prices`}>
            {d.traders.funded.demo + d.traders.funded.real}
          </Figure>
        </dl>
      </Section>

      <Section tone="light" title="Activity." id="activity">
        <p className="lead">
          The latest {d.feed.length} things that happened to challenges and the vault, newest first, each with its transaction. Trades are under{" "}
          <a className="link inline" href="#trading">
            Trading
          </a>
          .
        </p>
        <div className="feed-box">
          <Scroll label="Latest activity">
            <table className="list feed stack">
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
                    <td data-k="When">
                      <time dateTime={new Date(h.at * 1000).toISOString()} title={dateTime(h.at)}>
                        {ago(now, h.at)}
                      </time>
                    </td>
                    <th scope="row">
                      <i aria-hidden="true">{MARK[h.kind]}</i> {said(h, asset)}
                    </th>
                    <td data-k="Who">{h.trader ? <Trader id={h.trader} /> : <span className="soft">operator</span>}</td>
                    <td data-k="Challenge">{h.challenge !== undefined ? <ChallengeLink id={h.challenge} account={h.account ?? accountOf.get(h.challenge)} /> : ""}</td>
                    <td data-k="On chain">
                      <TxLink network={network} hash={h.tx} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        </div>
      </Section>

      <Section tone="night" title="Revenue." id="revenue">
        <p className="lead">Challenge fees, by the {by}. A fee goes to the contract in the same transaction that opens the challenge.</p>
        <dl className="figures">
          <Figure label="Today" hint={`${asset} · ${plural(d.revenue.soldToday, "challenge")} sold`}>
            {tokens(d.revenue.today, 0)}
          </Figure>
          <Figure label="Challenges sold" hint={`${tokens(d.revenue.total, 0)} ${asset} in fees`}>
            {d.revenue.sold}
          </Figure>
          <Figure label="Average fee" hint={asset}>
            {tokens(d.revenue.average)}
          </Figure>
        </dl>
        <div className="pair">
          <TimeChart
            points={d.days.map((x) => ({ at: x.day, bar: num(x.fees), line: num(x.totalFees) }))}
            hourly={hourly}
            bar={`Fees each ${by}`}
            line="Fees so far"
            format={whole}
            same
            label={`Fees by the ${by}: ${tokens(d.revenue.total, 0)} ${asset} in all.`}
          />
          <Scroll label="Fees by plan">
            <table className="list stack">
              <thead>
                <tr>
                  <th scope="col">Plan</th>
                  <th scope="col" className="num">
                    Fee
                  </th>
                  <th scope="col" className="num">
                    Most it pays
                  </th>
                  <th scope="col" className="num">
                    Sold
                  </th>
                  <th scope="col" className="num">
                    Fees
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.plans.map((p) => (
                  <tr key={p.id} className={p.sold === 0 ? "quiet" : undefined}>
                    <th scope="row">{p.name}</th>
                    <td className="num" data-k="Fee">
                      {tokens(p.fee, 0)}
                    </td>
                    <td className="num" data-k="Most it pays">
                      {tokens(p.cap, 0)}
                    </td>
                    <td className="num" data-k="Sold">
                      {p.sold}
                    </td>
                    <td className="num" data-k="Fees">
                      {tokens(p.fees, 0)} <span className="soft">{pct(p.share)}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="soft small after">
              “Most it pays” is the most one challenge can ever be paid, set aside when it is sold. On {sprint} it is below the fee, because its
              prices are public in advance.
            </p>
          </Scroll>
        </div>
      </Section>

      <Section tone="light" title="Evaluations." id="evaluations">
        <p className="lead">
          How far the challenges sold got. The contract decides each one from the trader’s orders and the prices; there is no one else to ask.
        </p>
        <div className="funnels">
          <FunnelBars title="Real prices" f={d.funnels.real} note={realRange} />
          <FunnelBars title={sprint} f={d.funnels.demo} note="the demo on made-up prices" />
        </div>
        <div className="pair">
          <TimeChart
            points={d.days.map((x) => ({ at: x.day, line: x.decided.demo >= 3 ? (x.passed.demo / x.decided.demo) * 100 : undefined }))}
            hourly={hourly}
            line={`Pass rate so far, ${sprint}, %`}
            format={count}
            max={100}
            label={`The share of decided ${sprint} evaluations that were passed, by the ${by}, once three were decided: ${pct(d.rates.demo.rate)} now.`}
          />
          <Scroll label="Where each plan's challenges stand">
            <table className="list stack">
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
                    Funded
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
                  <tr key={p.id} className={p.sold === 0 ? "quiet" : undefined}>
                    <th scope="row">{p.name}</th>
                    <td className="num" data-k="Phase 1">
                      {p.inPhase1}
                    </td>
                    <td className="num" data-k="Phase 2">
                      {p.inPhase2}
                    </td>
                    <td className="num" data-k="Funded now">
                      {p.funded}
                    </td>
                    <td className="num" data-k="Failed">
                      {p.failed}
                    </td>
                    <td className="num" data-k="Expired">
                      {p.expired}
                    </td>
                    <td className="num" data-k="Pass rate">
                      {pct(p.passRate)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="soft small after">
              Pass rate: challenges funded over those funded plus those that ended before it. Breaking a loss limit counts as failed, a week (on{" "}
              {sprint}) or a month without an order as expired, once that is recorded on chain.
            </p>
          </Scroll>
        </div>
      </Section>

      <Section tone="night" title="Trading." id="trading">
        <p className="lead">
          Every fill the venue recorded, on the prices of the oracle named in the plan. Positions are simulated: no order goes to a market, and no
          token backs the amounts below.
        </p>
        <dl className="figures">
          <Figure label="Volume" hint={`simulated notional, ${plural(d.trading.real.fills + d.trading.demo.fills, "fill")}`}>
            {tokens(d.trading.real.volume + d.trading.demo.volume, 0)}
          </Figure>
          <Figure label="Open now" hint={`${tokens(d.open.long, 0)} long, ${tokens(d.open.short, 0)} short, ${plural(d.open.positions, "position")}`}>
            {tokens(d.open.long + d.open.short, 0)}
          </Figure>
          <Figure label="Traders’ result, real prices" hint="closed trades, after fees" tone={d.trading.real.result >= 0n ? "up" : "down"}>
            {signed(d.trading.real.result, 0)}
          </Figure>
          <Figure label={`Traders’ result, ${sprint}`} hint="closed trades, after fees" tone={d.trading.demo.result >= 0n ? "up" : "down"}>
            {signed(d.trading.demo.result, 0)}
          </Figure>
        </dl>
        <div className="pair">
          <TimeChart
            points={d.days.map((x) => ({ at: x.day, bar: num(x.volume) }))}
            hourly={hourly}
            bar={`Volume each ${by}`}
            format={whole}
            label={`Simulated volume by the ${by}: ${tokens(d.trading.real.volume + d.trading.demo.volume, 0)} in all.`}
          />
          <Scroll label="Volume and open positions by market">
            <table className="list stack">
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
                    Open long
                  </th>
                  <th scope="col" className="num">
                    Open short
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.markets.map((m) => (
                  <tr key={`${m.market}|${m.demo}`}>
                    <th scope="row">
                      {m.market} <span className="soft">{m.demo ? sprint : "real"}</span>
                    </th>
                    <td className="num" data-k="Fills">
                      {m.fills}
                    </td>
                    <td className="num" data-k="Volume">
                      {tokens(m.volume, 0)} <span className="soft">{pct(m.share)}</span>
                    </td>
                    <td className="num" data-k="Open long">
                      {tokens(m.long, 0)}
                    </td>
                    <td className="num" data-k="Open short">
                      {tokens(m.short, 0)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        </div>
        <h3 className="t3 after">Latest fills.</h3>
        <Scroll label="Latest fills">
          <table className="list feed stack">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">What</th>
                <th scope="col">Challenge</th>
                <th scope="col">On chain</th>
              </tr>
            </thead>
            <tbody>
              {d.fills.map((h) => (
                <tr key={h.id} data-kind={h.kind}>
                  <td data-k="When">
                    <time dateTime={new Date(h.at * 1000).toISOString()} title={dateTime(h.at)}>
                      {ago(now, h.at)}
                    </time>
                  </td>
                  <th scope="row">
                    <i aria-hidden="true">{MARK[h.kind]}</i> {said(h, asset)} <span className="soft">· {h.demo ? sprint : h.plan}</span>
                  </th>
                  <td data-k="Challenge">{h.challenge !== undefined ? <ChallengeLink id={h.challenge} account={h.account} /> : ""}</td>
                  <td data-k="On chain">
                    <TxLink network={network} hash={h.tx} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      </Section>

      <Section tone="light" title="Funded." id="funded">
        <p className="lead">Challenges that passed their evaluation. Their rewards are paid from what was set aside for them when they were sold.</p>
        <dl className="figures">
          <Figure label="Funded now" hint={`${plural(funded.length, "challenge")} funded so far`}>
            {d.capital.fundedNow}
          </Figure>
          <Figure label="Simulated capital funded" hint="simulated; no token backs it">
            {tokens(d.capital.funded, 0)}
          </Figure>
        </dl>
        <div className="pair">
          <TimeChart
            points={d.days.map((x) => ({ at: x.day, bar: x.funded, line: x.everFunded }))}
            hourly={hourly}
            bar={`Funded each ${by}`}
            line="Funded so far"
            format={count}
            same
            label={`Challenges funded by the ${by}: ${funded.length} in all.`}
          />
          {funded.length > 0 && (
            <Scroll label="Funded challenges">
              <table className="list stack">
                <thead>
                  <tr>
                    <th scope="col">Challenge</th>
                    <th scope="col">Trader</th>
                    <th scope="col">Plan</th>
                    <th scope="col">Funded</th>
                    <th scope="col" className="num">
                      Paid
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {funded.slice(0, SHOWN).map((c) => (
                    <tr key={c.id.toString()}>
                      <th scope="row">
                        <ChallengeLink id={c.id} account={c.account} />
                      </th>
                      <td data-k="Trader">
                        <Trader id={c.trader} />
                      </td>
                      <td data-k="Plan">
                        {nameOf(c.product)}
                        {demoOf(c.product) && <span className="soft"> made-up prices</span>}
                      </td>
                      <td data-k="Funded">{dateTime(c.funded_at)}</td>
                      <td className="num" data-k="Paid">
                        {tokens(c.paid)} {asset}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Scroll>
          )}
        </div>
      </Section>

      <Section tone="night" title="Payouts." id="payouts">
        <p className="lead">
          The trader signs the claim and the contract pays in that same transaction: nobody approves it, and it cannot be held back.
        </p>
        <dl className="figures">
          <Figure label="Paid in all" hint={`${asset} · ${plural(d.payouts.count, "payout")}, largest ${tokens(d.payouts.largest)}`}>
            {tokens(d.payouts.total)}
          </Figure>
          <Figure label="Claim to payment" hint="the claim is the transfer">
            <small>Same transaction</small>
          </Figure>
          {d.payouts.firstAfter !== undefined && (
            <Figure label="Funded to first reward" hint="median; the trader picks when to claim">
              {span(d.payouts.firstAfter)}
            </Figure>
          )}
        </dl>
        <div className="pair">
          <TimeChart
            points={d.days.map((x) => ({ at: x.day, bar: num(x.paid), line: num(x.totalPaid) }))}
            hourly={hourly}
            bar={`Paid each ${by}`}
            line="Paid so far"
            format={cents}
            same
            label={`Rewards paid by the ${by}: ${tokens(d.payouts.total)} ${asset} in all.`}
          />
          {d.payments.length === 0 ? (
            <p className="lead">No reward has been claimed from this contract yet.</p>
          ) : (
            <Scroll label="Payouts">
              <table className="list stack">
                <thead>
                  <tr>
                    <th scope="col">Amount</th>
                    <th scope="col">When</th>
                    <th scope="col">Trader</th>
                    <th scope="col">Plan</th>
                    <th scope="col">Transaction</th>
                  </tr>
                </thead>
                <tbody>
                  {d.payments.slice(0, SHOWN).map((p) => (
                    <tr key={`${p.tx}:${p.challenge}`}>
                      <th scope="row">
                        {tokens(p.amount)} {asset}{" "}
                        <Link className="link inline small" href={`/certificate/${p.challenge}`}>
                          Certificate
                        </Link>
                      </th>
                      <td data-k="When">{dateTime(p.at)}</td>
                      <td data-k="Trader">
                        <Trader id={p.trader} />
                      </td>
                      <td data-k="Plan">{p.plan}</td>
                      <td data-k="Transaction">
                        <TxLink network={network} hash={p.tx} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {d.payments.length > SHOWN && <p className="soft small after">The {SHOWN} most recent of {d.payments.length}.</p>}
            </Scroll>
          )}
        </div>
      </Section>

      <Section
        tone="light"
        title={d.reserve.covered ? "Proof of reserve: it holds more than it could owe." : "Proof of reserve: it holds less than it could owe."}
        id="reserve"
      >
        <p className="lead">
          Each challenge’s most it can be paid is set aside when it is sold, and the contract refuses a sale it cannot cover. What it holds is read
          from the {asset} token’s own ledger, not from the contract.
        </p>
        <div className="vault" role="img" aria-label={`Of ${tokens(held, 0)} held, ${tokens(vault.reserved, 0)} (${reservedShare}%) is set aside for traders.`}>
          <i style={{ width: `${Math.max(reservedShare, 0.6)}%` }} />
        </div>
        <div className="vault-key small" aria-hidden="true">
          <span>
            <i className="set" /> Set aside {tokens(vault.reserved, 0)} · {reservedShare}%
          </span>
          <span>
            <i className="free" /> Free {tokens(vault.free, 0)} · {Math.round((100 - reservedShare) * 100) / 100}%
          </span>
        </div>
        <dl className="figures">
          <Figure label="Held by the contract" hint={asset}>
            {tokens(held, 0)}
          </Figure>
          <Figure label="Set aside for traders" hint="the admin cannot withdraw it">
            {tokens(vault.reserved, 0)}
          </Figure>
          <Figure label="Free" hint="backs new sales; the admin may withdraw it">
            {tokens(vault.free, 0)}
          </Figure>
          {d.reserve.covers !== undefined && (
            <Figure label="Covers what it could owe" hint="held over set aside">
              {d.reserve.covers.toLocaleString("en-US")}×
            </Figure>
          )}
        </dl>
        <div className="pair">
          <TimeChart
            points={d.days.map((x) => ({ at: x.day, line: num(x.reserved) }))}
            hourly={hourly}
            line="Set aside for traders"
            format={whole}
            label={`What the contract had set aside for traders at the end of each ${by}, by its events: ${tokens(vault.reserved, 0)} ${asset} now.`}
          />
          <div>
            <h3 className="t3">Where it came from.</h3>
            <Scroll label="Where what the contract holds came from">
              <table className="list sources">
                <tbody>
                  <tr>
                    <th scope="row">Put in by the operator</th>
                    <td className="num">{tokens(d.reserve.sources.funded)}</td>
                  </tr>
                  <tr>
                    <th scope="row">Fees</th>
                    <td className="num">+{tokens(d.reserve.sources.fees)}</td>
                  </tr>
                  <tr>
                    <th scope="row">Rewards paid</th>
                    <td className="num">{d.reserve.sources.paid > 0n ? "−" : ""}{tokens(d.reserve.sources.paid)}</td>
                  </tr>
                  <tr>
                    <th scope="row">Withdrawn</th>
                    <td className="num">{d.reserve.sources.withdrawn > 0n ? "−" : ""}{tokens(d.reserve.sources.withdrawn)}</td>
                  </tr>
                  <tr className="total">
                    <th scope="row">Held</th>
                    <td className="num">{tokens(held)}</td>
                  </tr>
                </tbody>
              </table>
            </Scroll>
          </div>
        </div>
        {d.checks.length > 0 ? (
          <>
            <h3 className="t3 after">The events add up.</h3>
            <p className="narrow">
              Every transfer in or out of the vault, and every amount set aside or released, is an event. Added up from the deployment on, they must give
              what the contract and the token say now.
            </p>
            <Scroll label="The events against the contract">
              <table className="list checks stack">
                <thead>
                  <tr>
                    <th scope="col">Figure</th>
                    <th scope="col" className="num">
                      Sum of the events
                    </th>
                    <th scope="col" className="num">
                      The contract says
                    </th>
                    <th scope="col">Agree</th>
                  </tr>
                </thead>
                <tbody>
                  {d.checks.map((c) => (
                    <tr key={c.what}>
                      <th scope="row">{c.what}</th>
                      <td className="num" data-k="Sum of the events">
                        {tokens(c.events)}
                      </td>
                      <td className="num" data-k="The contract says">
                        {tokens(c.contract)}
                      </td>
                      <td data-k="Agree" className={c.events === c.contract ? "same" : "differs"}>
                        {c.events === c.contract
                          ? "✓ Same"
                          : `Differs by ${tokens(c.contract - c.events)}${c.what.startsWith("Held") ? ": sent to the contract directly" : ""}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Scroll>
          </>
        ) : (
          <p className="soft small after">Some ledgers since the deployment are neither kept nor held by the RPC any more, so the events are not added up here.</p>
        )}
      </Section>

      <Section tone="night" title="Addresses." id="addresses">
        <p className="lead">Everything above is read from these. None of the contracts can be changed: a fix is a new contract, listed below when there is one.</p>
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
                <th scope="row">{sprint} price series</th>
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
        {replaced.length > 0 && (
          <>
            <h3 className="t3 after">Contracts before these.</h3>
            <p className="narrow">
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
          <Scroll label="Cheat attempts">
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
          </Scroll>
        </Section>
      )}
    </div>
  );
}
