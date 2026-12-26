"use client";

import Link from "next/link";
import { useRef, useState, type ReactNode } from "react";
import { Stage } from "@ordealprop/sdk";
import { money, signed, signedPercent, tokens } from "@/lib/format";
import { share } from "@/lib/risk";
import { endedStage } from "@/lib/topline";
import { Notes } from "./Notes";
import { Range } from "./Range";
import { useDesk } from "./desk";
import { Access, AccountItems, DailyFacts, MaxFacts, Reset, TargetFacts, type Part } from "./TopBar";
import { toneOf } from "./ui";
import { useTerm } from "./useTerminal";
import { WatchingBody } from "./Watching";

const SITE = [
  ["/plans", "Plans"],
  ["/dashboard", "Dashboard"],
  ["/verify", "Verify"],
  ["/transparency", "Transparency"],
  ["/rules", "Rules"],
  ["/faq", "FAQ"],
  ["/status", "Status"],
] as const;

function Row({ k, children, tone }: { k: string; children: ReactNode; tone?: string }) {
  return (
    <div>
      <dt>{k}</dt>
      <dd>{tone ? <span className={tone}>{children}</span> : children}</dd>
    </div>
  );
}

/** One rule in the Account view: what is left of it, and what it means. */
function RulePart({ name, left, children }: { name: string; left: ReactNode; children: ReactNode }) {
  return (
    <section className="tb-me-rule" aria-label={name}>
      <h3 className="tb-head">
        <b>{name}</b>
        <span>{left}</span>
      </h3>
      {children}
    </section>
  );
}

function Account() {
  const t = useTerm();
  const { a, live, s, limits, asset } = t;
  const [part, setPart] = useState<Part>();
  const back = useRef<HTMLElement | null>(null);
  const stage = live.evaluation.stage;
  // Its status counts too: an account that expired with a reward still owed is "Funded" to the program.
  const over = endedStage(stage, live.view.state.status) !== undefined;
  const open = s.equity - s.balance;
  const used = live.view.used_margin;
  const result = s.balance - s.start;
  const c = live.challenge;
  return (
    <>
      <Range />
      <Notes />
      {!a.mine && (
        <div className="tb-me-part tb-watch">
          <WatchingBody />
        </div>
      )}
      <dl className="tb-lines tb-me-part">
        {over ? (
          <>
            <Row k="Final balance">{money(s.balance)}</Row>
            <Row k="Result" tone={toneOf(result)}>
              {signed(result)} <small className="tb-pct">{signedPercent(share(result, s.start))}</small>
            </Row>
            <Row k="Max-loss floor">{money(s.maxLoss)}</Row>
            {(c.funded_at > 0n || c.paid > 0n) && (
              <Row k="Paid out">
                {tokens(c.paid)} {asset}
              </Row>
            )}
          </>
        ) : (
          <>
            <Row k="Equity">{money(s.equity)}</Row>
            <Row k="Balance">{money(s.balance)}</Row>
            <Row k="Open profit" tone={toneOf(open)}>
              {signed(open)}
              {open !== 0n && <small className="tb-pct"> {signedPercent(share(open, s.start))}</small>}
            </Row>
            <Row k="Margin used">{money(used)}</Row>
            <Row k="Margin free">{money(s.equity > used ? s.equity - used : 0n)}</Row>
          </>
        )}
      </dl>
      {!over && (
        <div className="tb-me-part">
          <RulePart name="Max loss" left={`${money(limits.maxLoss.left)} left`}>
            <MaxFacts />
          </RulePart>
          <RulePart
            name="Daily limit"
            left={
              <>
                {money(limits.daily.left)} left, new in <Reset />
              </>
            }
          >
            <DailyFacts />
          </RulePart>
          {s.target !== undefined && (
            <RulePart name={stage === Stage.Funded ? "Payouts open" : "Target"} left={s.target > s.balance ? `${money(s.target - s.balance)} to go` : "Reached"}>
              <TargetFacts />
            </RulePart>
          )}
        </div>
      )}
      <nav className="tb-me-items" aria-label="This account">
        <AccountItems
          list={false}
          onAccess={(p, from) => {
            back.current = from;
            setPart(p);
          }}
        />
        <a className="tb-item" href="#contracts">
          Contracts
        </a>
      </nav>
      <nav className="tb-me-items" aria-label="The site’s pages">
        {SITE.map(([href, name]) => (
          <Link key={href} className="tb-item" href={href}>
            {name}
          </Link>
        ))}
      </nav>
      {part && (
        <Access
          part={part}
          onClose={() => {
            setPart(undefined);
            back.current?.focus();
          }}
        />
      )}
    </>
  );
}

/** A phone's Account view: what the top bar and its menus hold on a desktop, which shows none of this. */
export function Me() {
  const { phone } = useDesk();
  return (
    <section className="t-me panel" aria-label="Account">
      {phone && <Account />}
    </section>
  );
}
