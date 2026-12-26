"use client";

import { useEffect, useRef, useState } from "react";
import {
  Breach,
  CHAINLINK_DECIMALS,
  FAR_APART,
  PropChallenge,
  Side,
  Status,
  rpcServer,
  secondOpinion,
  verifyAccount,
  verifyContracts,
  verifyLinks,
  type AccountAudit,
  type ContractCheck,
  type Deployment,
  type LinkCheck,
  type Network,
  type ProductEntry,
  type Proofs,
  type SecondOpinion,
} from "@ordealprop/sdk";
import { displayName } from "@/lib/catalog";
import { errorText } from "@/lib/errors";
import { explorer } from "@/lib/explorer";
import { assetLabel, clock, dateTime, day, price, signed, tokens } from "@/lib/format";
import { useSession } from "./app/Session";
import { Section, TxLink } from "./app/ui";

/** What each contract may do, in plain words; the function lists below back it up. */
const ROLES: Record<string, { name: string; role: string }> = {
  venue: {
    name: "Trading venue",
    role: "No admin and no upgrade function: nobody can change its code or an account’s rules after opening. Anyone may advance an account. Only the owner or a delegate places and cancels orders, and a delegate cannot claim, withdraw or move funds.",
  },
  prop_challenge: {
    name: "Challenge program",
    role: "No upgrade function. Its admin adds plans, switches them on or off, and withdraws free vault funds only. Nobody can change a plan. Funds set aside for rewards cannot be withdrawn. Anyone may fund the vault.",
  },
  demo_oracle: {
    name: "Demo prices",
    role: "The prices behind Sprint: a made-up series loaded once, then sealed. Sealed means no admin is left; the checks below read that.",
  },
  reflector_adapter: {
    name: "Price adapter",
    role: "Serves Reflector’s public prices from its own archive, which only grows, each under the time its five minutes began. Anyone may add prices Reflector has published. An archived price never changes, and one Reflector never published is a gap for everyone. The venue uses no price that is not archived.",
  },
};

/** Wait after a failed read; doubled each time, up to a minute. */
const RETRY_MS = 5_000;
/** An account's number, as far as the venue will ever count. */
const NUMBER = /^\d{1,18}$/;

/**
 * Reads until there is an answer, as the note under a failed read says, and from another RPC if this one is gone.
 * `missing`: what an answer still lacks.
 */
function useRead<T>(read: (network: Network, deployment: Deployment) => Promise<T>, missing?: (value: T) => string | undefined): [T | undefined, string | undefined] {
  const { network, deployment, reconnect } = useSession();
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    let wait = RETRY_MS;
    let next: ReturnType<typeof setTimeout> | undefined;
    const go = async () => {
      try {
        const v = await read(network, deployment);
        if (!live) return;
        setValue(v);
        const lacks = missing?.(v);
        if (lacks) throw new Error(lacks);
        setError(undefined);
      } catch (e) {
        if (!live) return;
        setError(errorText(e));
        reconnect();
        next = setTimeout(go, wait);
        wait = Math.min(wait * 2, 60_000);
      }
    };
    void go();
    return () => {
      live = false;
      clearTimeout(next);
    };
  }, [network, deployment, reconnect]);
  return [value, error];
}

/** Status of a recorded transaction as the RPC reports it now (it keeps about 7 days). */
type TxStatus = "SUCCESS" | "FAILED" | "NOT_FOUND" | "unreadable";

/** The RPC the page reads from. */
export function RpcHost() {
  return new URL(useSession().network.rpcUrl).host;
}

const lacksContract = (all: ContractCheck[]) => all.find((c) => c.error)?.error;
const readProducts = (network: Network, deployment: Deployment) => new PropChallenge(network, deployment.contracts.prop_challenge.id).products();

export function Verify({ proofs: recorded }: { proofs?: Proofs }) {
  const { network, deployment } = useSession();
  // Attempts recorded on earlier contracts say nothing about these ones.
  const proofs =
    recorded && recorded.venue === deployment.contracts.venue.id && recorded.program === deployment.contracts.prop_challenge.id ? recorded : undefined;
  const [txStatus, setTxStatus] = useState<Record<string, TxStatus>>({});
  const [contracts, noContracts] = useRead<ContractCheck[]>(verifyContracts, lacksContract);
  const [links, noLinks] = useRead<LinkCheck[]>(verifyLinks);
  const [products, noProducts] = useRead<ProductEntry[]>(readProducts);
  const error = noContracts ?? noLinks ?? noProducts;

  // Re-check each recorded attempt on chain.
  useEffect(() => {
    if (!proofs) return;
    const server = rpcServer(network);
    for (const a of proofs.attempts) {
      server.getTransaction(a.tx).then(
        (t) => setTxStatus((s) => ({ ...s, [a.tx]: t.status as TxStatus })),
        () => setTxStatus((s) => ({ ...s, [a.tx]: "unreadable" })),
      );
    }
  }, [network, proofs]);

  const oracleName = (id: string) =>
    id === deployment.contracts.reflector_adapter?.id
      ? "Reflector, through the price adapter"
      : id === deployment.contracts.demo_oracle?.id
        ? "demo prices"
        : id;
  const statusText = (allowed: boolean, st: TxStatus | undefined) => {
    if (st === undefined) return "checking…";
    if (st === "NOT_FOUND") return "older than the RPC keeps; see the explorer";
    if (st === "unreadable") return "could not be read now";
    const asMeant = st === (allowed ? "SUCCESS" : "FAILED");
    return `${st === "SUCCESS" ? "succeeded" : "failed"} on chain${asMeant ? "" : ", not as recorded"}`;
  };

  return (
    <>
      <Section tone="light" title="Replay an account.">
        <CheckAccount example={proofs?.account} />
      </Section>

      <Section tone="night" title="Is this the code we say it is?">
        <p className="lead">
          The SHA-256 of the code each contract runs, read from the chain now, against the hash recorded when it was deployed.
        </p>
        <BuiltBy deployment={deployment} />
        {error && (
          <p className="note bad" role="alert">
            {error}
          </p>
        )}
        {!contracts && !error && <p className="soft">Reading the contracts…</p>}
        <div className="contracts">
          {contracts?.map((c) => {
            const href = explorer(network, "contract", c.id);
            const about = ROLES[c.name];
            return (
              <article key={c.id}>
                <div>
                  <h3 className="t3">{about?.name ?? c.name}</h3>
                  <p className={c.matches ? "result" : c.error ? "result soft" : "result bad"}>
                    {c.matches ? "Hash matches" : c.error ? "Could not be read" : c.expected ? "Hash differs" : "No recorded hash"}
                  </p>
                </div>
                <div>
                  {about && <p>{about.role}</p>}
                  <dl className="hashes">
                    <dt>Contract</dt>
                    <dd className="mono wrap-any">{href ? <a href={href}>{c.id}</a> : c.id}</dd>
                    <dt>On chain</dt>
                    <dd className="mono wrap-any">{c.onChain ?? "–"}</dd>
                    <dt>Recorded</dt>
                    <dd className="mono wrap-any">{c.expected ?? "–"}</dd>
                  </dl>
                  <details>
                    <summary>Every function it has ({c.functions.length})</summary>
                    <p className="mono wrap-any">{c.functions.join(", ")}</p>
                  </details>
                </div>
              </article>
            );
          })}
        </div>
        <p className="soft small after wrap-any">
          Check one without this page: <code>stellar contract fetch --id &lt;contract&gt; --network {network.name} | sha256sum</code>
        </p>
      </Section>

      <Section tone="night" title="Do they point at each other?">
        {!links && !error && <p className="soft">Reading the links…</p>}
        {links && (
          <div className="scroll">
            <table className="list links">
              <tbody>
                {links.map((l) => (
                  <tr key={l.what}>
                    <td className={l.ok ? "result" : "result bad"}>{l.read ? "Read" : l.ok ? "Yes" : "No"}</td>
                    <th scope="row" className="wrap-any">
                      {l.what}
                      <span className="mono wrap-any">{l.detail}</span>
                    </th>
                  </tr>
                ))}
                {products?.map((p) => (
                  <tr key={`prices ${p.product.name}`}>
                    <td className="result">Read</td>
                    <th scope="row">
                      {displayName(p.product.name)} uses {oracleName(p.product.oracle)}
                      <span>a price counts once it is final, {p.product.finality_lag.toString()} seconds after its time</span>
                    </th>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {network.chainlink && deployment.contracts.reflector_adapter && <SecondOracle />}

      {proofs && (
        <Section tone="light" title="Attempts to cheat.">
          <p className="lead">
            Sent on {proofs.ranAt.slice(0, 10)} with fresh keys, on challenge {proofs.challenge}. The last column is read from the chain now. The ledger
            records that a refused call failed; its error code is in the transaction’s diagnostic events.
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
                {proofs.attempts.map((a) => (
                  <tr key={a.id}>
                    <th scope="row">
                      <b>{a.who}</b> {a.tried}
                    </th>
                    <td>
                      {a.allowed ? "Allowed" : "Refused"}
                      <span>{a.outcome}</span>
                    </td>
                    <td>
                      <TxLink network={network} hash={a.tx} />
                      <span>{statusText(a.allowed, txStatus[a.tx])}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}
    </>
  );
}

/** The newest prices that count here, next to Chainlink's of the same time. */
function SecondOracle() {
  const { network } = useSession();
  const [rows, error] = useRead<SecondOpinion[]>(secondOpinion);
  return (
    <Section tone="night" title="Does a second oracle agree?">
      <p className="lead">
        The newest prices that count here, next to the ones Chainlink had on Stellar at the same time. Ours are averages of five minutes of trades, and
        Chainlink writes a new price only when the market has moved by half a percent. So up to half a percent apart is normal, and more for a moment
        when the market moves fast.
      </p>
      {error && (
        <p className="note bad" role="alert">
          {error}
        </p>
      )}
      {!rows && !error && <p className="soft">Reading both oracles…</p>}
      {rows && (
        <div className="scroll">
          <table className="list">
            <thead>
              <tr>
                <th scope="col">Market</th>
                <th scope="col">Reflector, used here</th>
                <th scope="col">Chainlink, to compare</th>
                <th scope="col">Apart</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.asset}>
                  <th scope="row">{r.asset}</th>
                  <td>
                    {r.price === undefined ? "none" : price(r.price, r.decimals)}
                    <span>
                      trades from {clock(r.from).slice(0, 5)} to {clock(r.until).slice(0, 5)} UTC
                    </span>
                  </td>
                  <td>
                    {r.round ? price(r.round.price, CHAINLINK_DECIMALS) : "none"}
                    <span>{r.round ? `observed ${clock(r.round.time)}` : r.listed ? "gives no price now" : `no feed on ${network.name}`}</span>
                  </td>
                  <td className={r.apart !== undefined && Math.abs(r.apart) > FAR_APART ? "result bad" : undefined}>
                    {r.apart === undefined ? "–" : `${Math.abs(r.apart).toFixed(2)}%`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="soft small after">
        Chainlink’s prices fill no order here: one that is already on chain can be old, and <a href="/faq">whoever watches an exchange</a> would know the
        next one.
      </p>
    </Section>
  );
}

function BuiltBy({ deployment }: { deployment: Deployment }) {
  const { prop_challenge: program, reflector_adapter: adapter } = deployment.contracts;
  const all = deployment.build;
  const build = all ?? program.build;
  // The adapter is redeployed only with the program, but not every time.
  const both = !all && !!build && adapter?.build?.ciRun === build.ciRun;
  if (!build) return <p className="soft">This code was built on the deployer’s machine, not by CI.</p>;
  return (
    <p className="soft">
      {all ? "All contracts are" : both ? "The challenge program and the price adapter are" : "The challenge program is"} the code that{" "}
      <a href={build.url}>CI run {build.ciRun}</a> built from commit <span className="mono">{build.commit.slice(0, 7)}</span>: it recorded the same{" "}
      {all || both ? "hashes" : "hash"}.
      {!all && " The other contracts were built on the deployer’s machine."}
    </p>
  );
}

/** `example`: an account to start with, the one the recorded attempts were made on. */
function CheckAccount({ example }: { example?: string }) {
  const { network, deployment, reconnect } = useSession();
  const [account, setAccount] = useState(example ?? "");
  const [audit, setAudit] = useState<AccountAudit>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // A link with ?account=N is followed to see that account replayed.
  const followed = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const a = new URLSearchParams(window.location.search).get("account");
    if (followed.current || !a || !NUMBER.test(a)) return;
    followed.current = true;
    setAccount(a);
    // What comes of it is below the first screen.
    requestAnimationFrame(() => form.current?.closest("section")?.scrollIntoView());
    void replay(a);
  }, []);

  async function replay(number: string) {
    setAudit(undefined);
    if (!NUMBER.test(number)) return setError("Enter an account number, such as 1.");
    setError(undefined);
    setBusy(true);
    try {
      setAudit(await verifyAccount(network, deployment, BigInt(number)));
    } catch (err) {
      setError(errorText(err, true));
      reconnect();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className="lead">
        Your browser reads the account’s orders and the prices from the chain, applies the rules to them again, and compares each fill and the balance
        with what the contract did.
      </p>
      <form
        ref={form}
        onSubmit={(e) => {
          e.preventDefault();
          void replay(account);
        }}
        className="row check-form"
      >
        <label className="field">
          Account number
          <input value={account} onChange={(e) => setAccount(e.target.value.trim())} inputMode="numeric" autoComplete="off" />
        </label>
        <button type="submit" className="btn ink" disabled={busy}>
          {busy ? "Replaying…" : "Replay it"}
        </button>
      </form>
      <p className="soft small after">
        Each phase of a challenge has an account of its own, so this is not always the challenge’s number. The “Verify” links on a certificate and on a
        trading page bring the right one.{example && ` Account ${example} is the one the attempts below were made on.`}
      </p>
      <div aria-live="polite">
        {error && <p className="note bad">{error}</p>}
        {audit && <AuditView audit={audit} />}
      </div>
      <details className="after">
        <summary>What this checks, and what it does not</summary>
        <p>
          The venue writes down every request a trader made, and when. From those and the published prices this page works out what had to happen.
          Market orders and closes fill at the first price that counts for them, stops and stop losses at the one after the price that reached them,
          limits and take profits at their own price once a published one reaches it. Fees, profits, cancels and refused requests have to match, too.
        </p>
        <p>
          All of it has to come out the same: the balance, the margin of every order, and the equity at every price, held against both loss limits. The
          account has to end at the first price that breaks one, or once nobody has used it for too long, and not before.
        </p>
        <p>
          Public nodes keep events for about a week. Older ones come from a copy we keep, and nobody has to trust it: the ledger holds a hash of what every
          transaction did, for good, and each copy is compared with it. Checks it could not make are listed.
        </p>
      </details>
    </>
  );
}

/** What the loss limits, worked out again at every price, say of how the account ended, or that it goes on. */
function verdict({ ending: end, unwritten }: AccountAudit): string {
  if (!end && unwritten !== undefined) {
    const why = unwritten === Status.Halted ? "at a loss limit" : "as nobody had used it for too long";
    return `At none of the prices written to it was its equity below a loss limit. A later price has ended it, ${why}, and no transaction has written that yet. Anyone may send the one that does.`;
  }
  if (!end) return "At no price was its equity below a loss limit, and it is still open.";
  const at = dateTime(end.tick);
  if (end.breach === undefined) return `It ended on ${at}, as nobody had used it for too long. At no price was its equity below a loss limit.`;
  return `It ended on ${at}, at the first price that took its equity, ${tokens(end.equity)}, below ${end.breach === Breach.Daily ? "that day’s loss limit" : "its max-loss floor"}.`;
}

/** Where the events came from that public nodes no longer have. */
function copied({ transactions: n, matched }: NonNullable<AccountAudit["kept"]>): string {
  const one = n === 1;
  return `Public nodes no longer have the events of ${one ? "one of its transactions" : `${n} of its transactions`}, so ${one ? "it was" : "they were"} read from our copy. The ledger keeps a hash of what every transaction did, and ${
    matched === n ? (one ? "the copy matches it" : "every copy matches its own") : `${matched} of ${n} could be matched with it`
  }.`;
}

function AuditView({ audit }: { audit: AccountAudit }) {
  if (!audit.ours) {
    return (
      <div className="audit">
        <p className="t3">Account {audit.account.toString()} is not an OrdealProp challenge.</p>
        <p>
          The venue is open to everyone: anyone can open accounts on it with rules and prices of their own. This one was opened by{" "}
          <span className="mono wrap-any">{audit.info.manager}</span>, and nothing that happened on it says anything about our challenges.
        </p>
      </div>
    );
  }
  const ok = audit.problems.length === 0;
  const fills = `${audit.fills.length} ${audit.fills.length === 1 ? "fill" : "fills"}`;
  return (
    <div className="audit">
      <p className={ok ? "t3" : "t3 bad"}>
        {!ok
          ? `Account ${audit.account} breaks the rules in ${audit.problems.length === 1 ? "one place" : `${audit.problems.length} places`}.`
          : audit.fills.length === 0
            ? `Account ${audit.account} has no fill to check${audit.complete ? "" : " in the last week of events"}.`
            : audit.unverified.length === 0
              ? `Account ${audit.account} follows the rules in ${audit.fills.length === 1 ? "its one fill" : `all ${fills}`}.`
              : `Account ${audit.account} breaks no rule in ${fills}, but ${audit.unverified.length === 1 ? "one check" : `${audit.unverified.length} checks`} could not be made.`}
      </p>
      {audit.complete && audit.expectedBalance !== undefined && audit.expectedBalance === audit.balance && (
        <p>Its balance of {tokens(audit.balance)} is the start plus its profits minus its fees.</p>
      )}
      {audit.limitsReplayed && <p>{verdict(audit)}</p>}
      {audit.kept && <p>{copied(audit.kept)}</p>}
      {!ok && (
        <ul className="note bad">
          {audit.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {audit.unverified.length > 0 && (
        <details>
          <summary>Not checked ({audit.unverified.length})</summary>
          <ul>
            {audit.unverified.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </details>
      )}
      {audit.fills.length > 0 && (
        <div className="scroll">
          <table className="list book">
            <thead>
              <tr>
                <th scope="col">Fill</th>
                <th scope="col">Price time</th>
                <th scope="col" className="num">
                  Filled at
                </th>
                <th scope="col" className="num">
                  Published price
                </th>
                <th scope="col" className="num">
                  Fee
                </th>
                <th scope="col" className="num">
                  Profit
                </th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {audit.fills.map((f, i) => (
                <tr key={i}>
                  <th scope="row">
                    {f.closing ? "Close" : "Open"} {assetLabel(audit.info.markets[f.market]!.asset)} {f.side === Side.Long ? "long" : "short"} {tokens(f.notional)}{" "}
                    <span className="soft small">#{f.order}</span>
                  </th>
                  <td>
                    {clock(f.tick)}
                    <span>{day(f.tick)}</span>
                  </td>
                  <td className="num">{price(f.price)}</td>
                  <td className="num">{f.tickPrice !== undefined ? price(f.tickPrice) : "–"}</td>
                  <td className="num">{tokens(f.fee)}</td>
                  <td className="num">{f.closing ? signed(f.realized) : "–"}</td>
                  <td title={[...f.problems, ...f.unverified].join("; ")}>
                    {f.problems.length > 0 ? "Breaks a rule" : f.unverified.length > 0 ? "Partly checked" : "Correct"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
