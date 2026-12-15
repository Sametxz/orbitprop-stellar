"use client";

import { useEffect, useState } from "react";
import {
  PropChallenge,
  Side,
  isTestNetwork,
  lifetimeCap,
  rpcServer,
  verifyAccount,
  verifyContracts,
  verifyLinks,
  type AccountAudit,
  type ContractCheck,
  type LinkCheck,
  type Deployment,
  type Network,
  type ProductEntry,
  type Proofs,
} from "@orbitprop/sdk";
import { clock, errorText, price, signed, tokens } from "@/lib/format";

/** What each contract may do, in plain words; the function lists below back it up. */
const ROLES: Record<string, string> = {
  venue:
    "Trading core. No admin and no upgrade function: nobody can change its code or an account's rules after opening. Advancing is permissionless. Only the owner or a delegate places and cancels orders; a delegate cannot claim, withdraw or move funds.",
  prop_challenge:
    "The challenge program. No upgrade function. Its admin adds products and may change one (including its oracle) until the first is sold, switches products on or off, and withdraws free vault funds only; funds reserved for payouts cannot be withdrawn. Anyone may fund the vault.",
  demo_oracle:
    "Replay oracle for the demo product: a synthetic series loaded once, then sealed. Sealed means no admin is left (see the checks below).",
  reflector_adapter:
    "Serves Reflector's public price feed from its own append-only archive. Anyone may extend the archive with ticks Reflector has published; an archived price never changes, and a tick Reflector never published is a gap for everyone. The venue processes no tick past the archive.",
};

const explorer = (network: Network, id: string) =>
  network.name === "testnet" ? `https://stellar.expert/explorer/testnet/contract/${id}` : undefined;

/** Status of a proof transaction as the RPC reports it now (it keeps about 7 days). */
type TxStatus = "SUCCESS" | "FAILED" | "NOT_FOUND" | "unreadable";

export function Verify({ network, deployment, proofs: recorded }: { network: Network; deployment: Deployment; proofs?: Proofs }) {
  // Proofs recorded on earlier contracts say nothing about these ones.
  const proofs =
    recorded && recorded.venue === deployment.contracts.venue.id && recorded.program === deployment.contracts.prop_challenge.id
      ? recorded
      : undefined;
  const [txStatus, setTxStatus] = useState<Record<string, TxStatus>>({});
  const [contracts, setContracts] = useState<ContractCheck[]>();
  const [products, setProducts] = useState<ProductEntry[]>();
  const [vault, setVault] = useState<Awaited<ReturnType<PropChallenge["vault"]>>>();
  const [links, setLinks] = useState<LinkCheck[]>();
  const [error, setError] = useState<string>();
  const [account, setAccount] = useState("");
  const [audit, setAudit] = useState<AccountAudit>();
  const [busy, setBusy] = useState(false);
  const [auditError, setAuditError] = useState<string>();

  useEffect(() => {
    verifyContracts(network, deployment).then(setContracts, (e) => setError(errorText(e)));
    verifyLinks(network, deployment).then(setLinks, (e) => setError(errorText(e)));
    const program = new PropChallenge(network, deployment.contracts.prop_challenge.id);
    program.products().then(setProducts, (e) => setError(errorText(e)));
    program.vault().then(setVault, (e) => setError(errorText(e)));
  }, [network, deployment]);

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

  // Prefill from ?account=N.
  useEffect(() => {
    const a = new URLSearchParams(window.location.search).get("account");
    if (a && /^\d+$/.test(a)) setAccount(a);
  }, []);

  async function check(e: React.FormEvent) {
    e.preventDefault();
    if (!/^\d+$/.test(account)) return setAuditError("Enter an account number.");
    setBusy(true);
    setAudit(undefined);
    setAuditError(undefined);
    try {
      setAudit(await verifyAccount(network, deployment, BigInt(account)));
    } catch (err) {
      setAuditError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const oracleName = (id: string) =>
    id === deployment.contracts.reflector_adapter?.id
      ? "Reflector (through reflector_adapter)"
      : id === deployment.contracts.demo_oracle?.id
        ? "demo oracle (synthetic series)"
        : id;

  return (
    <main className="shell">
      <header className="top">
        <div>
          <h1>Verify it yourself</h1>
          <p className="muted">
            Everything below is read by your browser straight from the Stellar RPC ({network.rpcUrl}). This app
            only tells it which contract ids to look at; they are also in <code>deployments/{network.name}.json</code>{" "}
            in the repository. You still trust that file, this page&apos;s code and the RPC; to rule them out, run
            the same checks from the SDK (<code>verifyContracts</code>, <code>verifyLinks</code>,{" "}
            <code>verifyAccount</code>) against an RPC of your choice.
          </p>
        </div>
        <div className="net">
          <span className="pill">{network.name}</span>
          <a href="/">Back to the app</a>
        </div>
      </header>

      {error && <p className="error" role="alert">{error}</p>}

      <section className="panel">
        <h2>Contracts</h2>
        <p className="muted small">
          The SHA-256 of the WASM each contract runs, read from the chain, against the hash recorded when it was
          deployed. Check one yourself: <code>stellar contract fetch --id &lt;id&gt; --network {network.name} | sha256sum</code>.
        </p>
        {deployment.build ? (
          <p className="muted small">
            These WASMs were built by CI run{" "}
            <a href={deployment.build.url} target="_blank" rel="noreferrer">
              {deployment.build.ciRun}
            </a>{" "}
            from commit <span className="mono">{deployment.build.commit.slice(0, 7)}</span>, which records their hashes
            (and, for a public repository, signs their build provenance).
          </p>
        ) : deployment.contracts.prop_challenge.build ? (
          <p className="muted small">
            <span className="mono">prop_challenge</span> was built by CI run{" "}
            <a href={deployment.contracts.prop_challenge.build.url} target="_blank" rel="noreferrer">
              {deployment.contracts.prop_challenge.build.ciRun}
            </a>{" "}
            from commit <span className="mono">{deployment.contracts.prop_challenge.build.commit.slice(0, 7)}</span>,
            which records its hash; the other contracts were built on the deployer&apos;s machine.
          </p>
        ) : (
          <p className="muted small">These WASMs were built on the deployer&apos;s machine, not by CI.</p>
        )}
        {!contracts && !error && <p className="muted">Reading contract code from the chain…</p>}
        {contracts?.map((c) => (
          <div key={c.id} className="verify-contract">
            <div className="row">
              <h3>
                {c.name}{" "}
                <span className={c.matches ? "pill good" : "pill bad"}>
                  {c.matches ? "hash matches" : c.expected ? "hash differs" : c.error ? "unreadable" : "no recorded hash"}
                </span>
              </h3>
              {explorer(network, c.id) ? (
                <a href={explorer(network, c.id)} target="_blank" rel="noreferrer" className="mono small">
                  {c.id}
                </a>
              ) : (
                <span className="mono small">{c.id}</span>
              )}
            </div>
            {ROLES[c.name] && <p>{ROLES[c.name]}</p>}
            <p className="mono small">
              on chain {c.onChain}
              <br />
              recorded {c.expected ?? "–"}
            </p>
            <details>
              <summary className="small">Functions it exports ({c.functions.length})</summary>
              <p className="mono small">{c.functions.join(", ")}</p>
            </details>
          </div>
        ))}
      </section>

      <section className="panel">
        <h2>How they are wired</h2>
        {!links && !error && <p className="muted">Reading links between contracts…</p>}
        <ul>
          {links?.map((l) => (
            <li key={l.what}>
              <span className={l.ok ? "pill good" : "pill bad"}>{l.ok ? "ok" : "check"}</span> {l.what}:{" "}
              <span className="mono small">{l.detail}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel">
        <h2>Price sources</h2>
        {!products && !error && <p className="muted">Reading products…</p>}
        <ul>
          {products?.map((p) => (
            <li key={p.product.name}>
              <strong>{p.product.name}</strong>: {oracleName(p.product.oracle)}, ticks count once final (
              {p.product.finality_lag.toString()}s after the tick).
            </li>
          ))}
        </ul>
        {deployment.contracts.reflector_adapter && (
          <p className="muted small">
            The adapter archives the Reflector feed{" "}
            <span className="mono">{deployment.contracts.reflector_adapter.source}</span>. Its prices are what
            Reflector&apos;s operators publish: OrbitProp cannot change them, but it does not check them either.
            Reflector keeps about a day of history, so each tick must be archived within about a day; one archived
            later is a gap, the same for every account. The keeper archives every pass and warns when the archive
            trails or gets a gap, and anyone can extend it.
          </p>
        )}
      </section>

      <section className="panel">
        <h2>Payout vault</h2>
        <p className="muted small">
          Each challenge&apos;s fee goes into the vault, and its lifetime payout cap is reserved there when it is
          bought: reserved funds cannot be withdrawn, and a challenge never gets more than its cap. A payout is the
          product&apos;s share of the funded account&apos;s profit above a buffer, claimed by the trader.
        </p>
        {!vault && !error && <p className="muted">Reading the vault…</p>}
        {vault && (
          <p>
            Free <strong>{tokens(vault.free)}</strong> · reserved <strong>{tokens(vault.reserved)}</strong> · fees in{" "}
            <strong>{tokens(vault.total_fees)}</strong> · paid out <strong>{tokens(vault.total_paid)}</strong> XLM
            {explorer(network, deployment.contracts.prop_challenge.id) && (
              <>
                {" "}
                (
                <a href={explorer(network, deployment.contracts.prop_challenge.id)} target="_blank" rel="noreferrer">
                  every payout on Stellar Expert
                </a>
                )
              </>
            )}
          </p>
        )}
        <ul>
          {products?.map((p) => {
            const cap = lifetimeCap(p.product);
            const practice = p.product.oracle === deployment.contracts.demo_oracle?.id;
            return (
              <li key={p.product.name}>
                <strong>{p.product.name}</strong>: fee {tokens(p.product.fee)}, share {p.product.rules.split_bps / 100} %,
                lifetime cap {tokens(cap)} XLM
                {practice && (cap < p.product.fee ? " (below the fee: its prices are public, so it is practice)" : " (not below the fee, although its prices are public)")}
                {p.active ? "" : ", switched off"}
              </li>
            );
          })}
        </ul>
      </section>

      {proofs && (
        <section className="panel">
          <h2>Cheat attempts on {proofs.network}</h2>
          <p className="muted small">
            Put on chain by <code>pnpm proofs</code> on {proofs.ranAt.slice(0, 10)} with fresh keys, on challenge{" "}
            {proofs.challenge} (<a href={`?account=${proofs.account}`}>account {proofs.account}</a>; {proofs.verified}).
            What anyone may do succeeded and changed no outcome; what is not theirs to do was refused by the
            contracts, as a failed transaction. The status next to each is read from the RPC now (it keeps about a
            week). The ledger records only that a refused call failed; its error code is in the transaction&apos;s
            diagnostic events, and the script checked it there before recording it.
          </p>
          <ul className="proofs">
            {proofs.attempts.map((a) => {
              const st = txStatus[a.tx];
              const asMeant = st === (a.allowed ? "SUCCESS" : "FAILED");
              const href = network.name === "testnet" ? `https://stellar.expert/explorer/testnet/tx/${a.tx}` : undefined;
              return (
                <li key={a.id}>
                  <span className={a.allowed ? "pill good" : "pill bad"}>{a.allowed ? "allowed" : "refused"}</span>{" "}
                  <strong>{a.who}</strong> {a.tried}: {a.outcome}.{" "}
                  {href ? (
                    <a href={href} target="_blank" rel="noreferrer" className="mono small">
                      {a.tx.slice(0, 10)}…
                    </a>
                  ) : (
                    <span className="mono small">{a.tx.slice(0, 10)}…</span>
                  )}{" "}
                  <span className="muted small">
                    {st === undefined
                      ? "checking…"
                      : st === "NOT_FOUND"
                        ? "older than the RPC keeps; see the explorer"
                        : st === "unreadable"
                          ? "could not read it now"
                          : `on chain: ${st === "SUCCESS" ? "succeeded" : "failed"}${asMeant ? "" : " (not as recorded!)"}`}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section className="panel">
        <h2>Check an account</h2>
        <p className="muted small">
          Reads the account&apos;s events and replays the engine&apos;s fill rules against the oracle: each fill matches
          its order (market, side, size); market, close, stop and stop-loss fills at the tick price; limit and
          take-profit fills at their own price, once the tick price reaches it; no earlier tick since the order was
          active would have filled it (an entry may wait while another open position has no price); a market order fills
          within its wait for a price and nothing fills after a cancel; no pending, cancelled or bracket order met its
          trigger without filling; the product&apos;s fee; a close realizes exactly the PnL from its entry; and the
          balance on chain equals the start plus realized PnL minus fees. It does not re-check margin or the daily
          and trailing limits (halts); checks it could not make are listed as not verified.
        </p>
        <form onSubmit={check} className="row">
          <label>
            Account <input value={account} onChange={(e) => setAccount(e.target.value.trim())} inputMode="numeric" size={8} />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? "Checking…" : "Check"}
          </button>
        </form>
        {auditError && <p className="error" role="alert">{auditError}</p>}
        {audit && <AuditView audit={audit} />}
      </section>

      {isTestNetwork(network) && (
        <p className="muted small">Test network: tokens and prices here have no value.</p>
      )}
    </main>
  );
}

function AuditView({ audit }: { audit: AccountAudit }) {
  const ok = audit.problems.length === 0;
  const full = ok && audit.unverified.length === 0;
  return (
    <>
      <p className={ok ? "notice" : "error"} role="status">
        {!ok
          ? `${audit.problems.length} problem(s) found in account #${audit.account}.`
          : full
            ? `All ${audit.fills.length} fill(s) of account #${audit.account} follow the rules.`
            : `No rule broken in the ${audit.fills.length} fill(s) of account #${audit.account}, but ${audit.unverified.length} check(s) could not be made.`}{" "}
        {audit.complete && audit.expectedBalance !== undefined && audit.expectedBalance === audit.balance
          ? `Balance ${tokens(audit.balance)} on chain = start + realized − fees.`
          : ""}
      </p>
      {!ok && (
        <ul className="error">
          {audit.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {audit.unverified.length > 0 && (
        <details>
          <summary className="small">Not verified ({audit.unverified.length})</summary>
          <ul className="muted small">
            {audit.unverified.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </details>
      )}
      {audit.fills.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Tick</th>
              <th>Order</th>
              <th>Fill</th>
              <th>Price</th>
              <th>Oracle at tick</th>
              <th>Fee</th>
              <th>Realized</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {audit.fills.map((f, i) => (
              <tr key={i}>
                <td>{clock(f.tick)}</td>
                <td>#{f.order}</td>
                <td>
                  {f.closing ? "close" : "open"} {f.side === Side.Long ? "long" : "short"} {tokens(f.notional)}
                </td>
                <td>{price(f.price)}</td>
                <td>{f.tickPrice !== undefined ? price(f.tickPrice) : "–"}</td>
                <td>{tokens(f.fee)}</td>
                <td>{f.closing ? signed(f.realized) : "–"}</td>
                <td title={[...f.problems, ...f.unverified].join("; ")}>
                  {f.problems.length > 0 ? "✗" : f.unverified.length > 0 ? "?" : "✓"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
