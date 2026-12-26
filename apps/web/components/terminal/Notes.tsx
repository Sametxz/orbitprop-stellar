"use client";

import Link from "next/link";
import { Stage, Status, isOver } from "@ordealprop/sdk";
import { Button } from "@/components/app/Status";
import { dateTime, day, money, tokens } from "@/lib/format";
import { nextOf, type Next } from "@/lib/next";
import { endsSoon, endsUnused } from "@/lib/standing";
import { useTerm } from "./useTerminal";

/** What the challenge asks of its owner next, or has come to; nothing while there is only trading to do. */
export function useNext(): Next | undefined {
  const { live, product, s, a, asset } = useTerm();
  return nextOf({ product, challenge: live.challenge, evaluation: live.evaluation, view: live.view, s, history: a.history.h, mine: a.mine, asset });
}

/** The calls that move a challenge on: each one transaction, followed until its outcome is known. */
export function useCalls() {
  const { a, asset } = useTerm();
  return {
    claim: () =>
      a.act("Claim your reward", async () => {
        const paid = await a.program.claim(a.id);
        return paid > 0n ? `${tokens(paid)} ${asset} is in your wallet.` : "The account had been halted, so nothing was paid.";
      }),
    progress: () =>
      a.act("Next stage", async () => {
        const next = await a.program.progress(a.id);
        if (isOver(next)) return "The account had ended before this, and the challenge with it.";
        const now = next === Stage.Funded ? "You are funded." : "You are in phase 2.";
        return `${now} This is your new account, back at the start. One-click trading and an agent’s access stayed with the old one.`;
      }),
    release: () =>
      a.act("Record the result", async () => {
        const now = await a.program.release(a.id);
        return now === undefined ? "Somebody had recorded it already." : "Recorded. The reserve went back to the vault.";
      }),
  };
}

/** What the stage has come to, with the one call it asks for. Also in the top bar's menus. */
export function Step({ next, compact }: { next: Next; compact?: boolean }) {
  const { a, live, s, asset } = useTerm();
  const calls = useCalls();
  const c = live.challenge;
  if (next.kind === "ended") {
    return (
      // Below a limit, in red; one that expired unused is no breach.
      <div className={live.view.state.status === Status.Halted ? "tb-note t-breach" : "tb-note"}>
        <p>
          <b>This challenge has ended.</b> <span className="soft">{next.text}</span>
        </p>
        {a.mine && (
          <p className="tb-acts">
            <Link className="tb-btn go" href="/plans">
              Start a new challenge
            </Link>
            {next.record && (
              <Button className="tb-btn plain" off={a.locked} onClick={() => void calls.release()} title="Writes the end on chain: the reserve set aside for its rewards goes back to the vault">
                Record the result
              </Button>
            )}
          </p>
        )}
      </div>
    );
  }
  if (next.kind === "passed") {
    return (
      <div className="tb-note">
        <p>
          <b>{next.title}</b> <span className="soft">The next stage runs on a new account, back at the start.</span>
        </p>
        <Button className="tb-btn go" off={a.locked} onClick={() => void calls.progress()}>
          {next.go}
        </Button>
      </div>
    );
  }
  if (next.kind === "reached") {
    return (
      <div className="tb-note">
        <p>{next.text}</p>
      </div>
    );
  }
  // Funded, with payouts still closed: nothing is owed yet, so no reward is the headline; what opens them is.
  if (next.opens !== undefined) {
    const toGo = next.opens > s.balance ? next.opens - s.balance : 0n;
    return (
      <div className="tb-note tb-reward tb-closed">
        <p className="tb-two">
          <b>Payouts open at {money(next.opens)}</b>
          <span className="tb-big">
            {toGo > 0n ? (
              <>
                {money(toGo)} <span className="dim">to go</span>
              </>
            ) : (
              "Reached"
            )}
          </span>
        </p>
        <p className="soft tb-more">
          Nothing is owed until then. The challenge pays at most the {tokens(c.reserved)} {asset} reserved.
        </p>
        {next.also && <p className="soft tb-more">{next.also}</p>}
        <p className="tb-acts">
          <Link className="tb-link" href={`/certificate/${c.id}`}>
            Certificate
          </Link>
        </p>
      </div>
    );
  }
  // Funded, with payouts open. An amount is "ready" only when the claim can be sent now. With nothing owed, what
  // was paid is the headline: a zero would look like a challenge that never paid.
  const paid = next.owed === 0n && next.paid > 0n;
  const who = paid ? (a.mine ? "Paid to you" : "Paid to the trader") : a.mine ? "Your reward" : "The trader’s reward";
  return (
    <div className={compact ? "tb-note tb-reward compact" : "tb-note tb-reward"}>
      {next.expired && <p className="floor">{next.expired}</p>}
      <p className="tb-two">
        <b>{who}</b>
        <span className="tb-big">
          {tokens(paid ? next.paid : next.owed)} <span className="dim">{asset}</span>
        </span>
      </p>
      <p className="soft tb-more">
        {next.ready ? "Ready to claim. " : next.owed > 0n ? "Earned so far, not claimable yet. " : ""}
        Reserved {tokens(c.reserved)}, paid so far {tokens(c.paid)} {asset}.
      </p>
      {next.text && <p className="soft tb-more">{next.text}</p>}
      <p className="tb-acts">
        {a.mine && next.ready && (
          <Button className="tb-btn go" off={a.locked} onClick={() => void calls.claim()}>
            Claim<span className="tb-amt">{` ${tokens(next.owed)} ${asset}`}</span>
          </Button>
        )}
        <Link className="tb-link" href={`/certificate/${c.id}`}>
          Certificate
        </Link>
      </p>
    </div>
  );
}

type T = ReturnType<typeof useTerm>;

/** Said while there is still time: an account nobody uses ends. Days count here, so the account's clock is read as it is drawn. */
function unusedOf({ a, setup, live }: T): string | undefined {
  const { idle_secs: idle } = setup.info.limits;
  const { state } = live.view;
  const at = endsUnused(idle, state);
  if (!endsSoon(at, idle, a.now())) return undefined;
  return `The last order here was placed or cancelled on ${day(state.touched_at)}. Without another one the account ends on ${dateTime(at)}, and what is open then closes at the price of that time.`;
}

/** The account behind the prices, in words; an exact account that is only not on chain yet is worth a word to its owner alone. */
function behindOf({ a, setup }: T): string | undefined {
  const f = a.fresh;
  if (!f || f.level === "ok" || (f.level === "lagging" && !a.mine)) return undefined;
  if (f.level === "stale") return "This account is far behind the latest prices. What you see stops short of them, and new orders wait.";
  if (f.level === "feed") {
    const secs = Number(f.feedBehind);
    const late = secs < 120 ? `${secs} seconds` : secs % 60 === 0 ? `${secs / 60} minutes` : `about ${Math.round(secs / 60)} minutes`;
    // Catching up records the archive too, when the price source is the Reflector adapter.
    return `The newest archived price is ${late} late. New orders wait until it arrives.`;
  }
  const prices = Number(f.chainBehind / (setup.info.resolution > 0n ? setup.info.resolution : 1n));
  return `${prices === 1 ? "The last price is" : `The last ${prices} prices are`} worked out here, not yet on chain.`;
}

/** Who brings an account that is behind up to date. */
function CatchUp() {
  const { a } = useTerm();
  if (!a.mine) return <span className="soft">Anyone can bring it up to date; the keeper usually does.</span>;
  if (a.helps) return <span className="soft">This page is catching it up.</span>;
  return (
    <Button className="tb-link" off={a.locked} onClick={() => void a.catchUp()}>
      Bring it up to date
    </Button>
  );
}

/**
 * Above the order form: what the challenge has come to and the call it asks
 * for, a claim, an account that is behind or ends unused, a page that cannot
 * refresh. Nothing while there is only trading to do. One loud thing at a time:
 * only the stage's call is in sulphur.
 */
export function Notes() {
  const t = useTerm();
  const { a } = t;
  const next = useNext();
  const over = next?.kind === "ended";
  const behind = over ? undefined : behindOf(t);
  const unused = over ? undefined : unusedOf(t);
  if (!a.loadError && !next && !behind && !unused) return null;
  return (
    <section className="t-notes panel" aria-label="Notes">
      {a.loadError && (
        <p className="tb-note floor" role="status">
          Could not refresh: {a.loadError}
        </p>
      )}
      {next && <Step next={next} />}
      {behind && (
        <p className="tb-note tb-line" role="status">
          {behind} <CatchUp />
        </p>
      )}
      {unused && (
        <p className="tb-note" role="status">
          {unused}
        </p>
      )}
    </section>
  );
}
