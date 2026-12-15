"use client";

import { useEffect, useState } from "react";
import {
  PropChallenge,
  Side,
  isTestNetwork,
  verifyAccount,
  verifyContracts,
  type AccountAudit,
  type ContractCheck,
  type Deployment,
  type Network,
  type ProductEntry,
} from "@orbitprop/sdk";
import { clock, errorText, price, signed, tokens } from "@/lib/format";

/** What each contract may do, in plain words; the function lists below back it up. */
const ROLES: Record<string, string> = {
  venue:
    "Trading core. No admin and no upgrade function: nobody can change its code or an account's rules after opening. Advancing is permissionless; only the owner or a delegate places orders, and a delegate can never move money.",
  prop_challenge:
    "The challenge program. Its admin can add products (frozen once sold), switch them on or off, fund the vault and withdraw free funds only; reserved payouts cannot be withdrawn.",
  demo_oracle: "Replay oracle for the demo product: a series loaded once and sealed (see series_hash).",
  reflector_adapter:
    "Wraps Reflector's public price feed and archives its ticks. Anyone may archive a tick, once; an archived price can never change.",
};

const explorer = (network: Network, id: string) =>
  network.name === "testnet" ? `https://stellar.expert/explorer/testnet/contract/${id}` : undefined;

export function Verify({ network, deployment }: { network: Network; deployment: Deployment }) {
  const [contracts, setContracts] = useState<ContractCheck[]>();
  const [products, setProducts] = useState<ProductEntry[]>();
  const [error, setError] = useState<string>();
  const [account, setAccount] = useState("");
  const [audit, setAudit] = useState<AccountAudit>();
  const [busy, setBusy] = useState(false);
  const [auditError, setAuditError] = useState<string>();

  useEffect(() => {
    verifyContracts(network, deployment).then(setContracts, (e) => setError(errorText(e)));
    new PropChallenge(network, deployment.contracts.prop_challenge.id).products().then(setProducts, (e) => setError(errorText(e)));
  }, [network, deployment]);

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
            in the repository.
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
        {!contracts && !error && <p className="muted">Reading contract code from the chain…</p>}
        {contracts?.map((c) => (
          <div key={c.id} className="verify-contract">
            <div className="row">
              <h3>
                {c.name}{" "}
                <span className={c.matches ? "pill good" : "pill bad"}>{c.matches ? "hash matches" : "hash differs"}</span>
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
            The adapter reads the Reflector feed <span className="mono">{deployment.contracts.reflector_adapter.source}</span>.
          </p>
        )}
      </section>

      <section className="panel">
        <h2>Check an account</h2>
        <p className="muted small">
          Reads the account&apos;s events and checks every fill against the oracle: market, stop and stop-loss fills at
          the tick price; limit and take-profit fills at their own price, never better for the trader than the tick;
          never before the order was active; the product&apos;s fee; a close realizes exactly the PnL from its entry;
          and the balance on chain equals the start plus realized PnL minus fees.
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
  return (
    <>
      <p className={ok ? "notice" : "error"} role="status">
        {ok
          ? `All ${audit.fills.length} fill(s) of account #${audit.account} follow the rules.`
          : `${audit.problems.length} problem(s) found.`}{" "}
        {audit.complete && audit.expectedBalance !== undefined
          ? `Balance ${tokens(audit.balance)} on chain = start + realized − fees (${tokens(audit.expectedBalance)}).`
          : "Some events are older than the RPC keeps, so the balance was not reconciled."}
      </p>
      {!ok && (
        <ul className="error">
          {audit.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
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
                <td>{f.problems.length === 0 ? "✓" : "✗"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
