"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  EventReader,
  PropChallenge,
  freighterWallet,
  localDevWallet,
  type Deployment,
  type Network,
  type ProductEntry,
  type Signer,
  type Wallet,
} from "@orbitprop/sdk";
import { AccountPanel } from "./AccountPanel";
import { errorText, short, tokens } from "@/lib/format";

export function App({ network, deployment }: { network: Network; deployment: Deployment }) {
  const [signer, setSigner] = useState<Signer>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [products, setProducts] = useState<ProductEntry[]>();
  const [accounts, setAccounts] = useState<bigint[]>([]);
  const [selected, setSelected] = useState<bigint>();

  const pcId = deployment.contracts.prop_challenge.id;
  const program = useMemo(() => new PropChallenge(network, pcId, signer), [network, pcId, signer]);

  // The dev wallet needs localStorage, so it is added after mount; the server
  // and the first client render then show the same buttons.
  const [wallets, setWallets] = useState<Wallet[]>(() => [freighterWallet(network)]);
  useEffect(() => {
    if (network.name === "local") setWallets([freighterWallet(network), localDevWallet(network, window.localStorage)]);
  }, [network]);

  useEffect(() => {
    program.products().then(setProducts, (e) => setError(errorText(e)));
  }, [program]);

  // Find this trader's challenges from the program's Joined events.
  const findAccounts = useCallback(async (address: string) => {
    const reader = new EventReader(network, deployment);
    const found: bigint[] = [];
    let page = await reader.read({ startLedger: deployment.startLedger ?? 1 });
    while (page.events.length > 0) {
      for (const e of page.events) {
        if (e.source === "prop_challenge" && e.event.name === "Joined" && e.event.data.trader === address && e.event.data.account !== undefined) {
          found.push(e.event.data.account);
        }
      }
      page = await reader.read({ cursor: page.cursor });
    }
    return found;
  }, [network, deployment]);

  async function connect(w: Wallet) {
    setError(undefined);
    setBusy(`Connecting ${w.name}…`);
    try {
      const s = await w.connect();
      setSigner(s);
      const found = await findAccounts(s.address);
      setAccounts(found);
      setSelected(found.at(-1));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(undefined);
    }
  }

  async function join(id: number) {
    setError(undefined);
    setBusy("Joining: paying the fee and opening a venue account…");
    try {
      const account = await program.join(id);
      setAccounts((a) => [...a, account]);
      setSelected(account);
      setProducts(await program.products());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <main className="shell">
      <header className="top">
        <div>
          <h1>OrbitProp</h1>
          <p className="muted">Prop challenges with on-chain rules and an on-chain price feed.</p>
        </div>
        <div className="net">
          <span className="pill">{network.name}</span>
          {signer ? (
            <span className="pill strong" title={signer.address}>{short(signer.address)}</span>
          ) : (
            wallets.map((w) => (
              <button key={w.id} onClick={() => connect(w)} disabled={!!busy}>
                Connect {w.name}
              </button>
            ))
          )}
        </div>
      </header>

      {busy && <p className="notice">{busy}</p>}
      {error && <p className="error" role="alert">{error}</p>}

      <section>
        <h2>Challenges</h2>
        {!products ? (
          <p className="muted">Loading products…</p>
        ) : (
          <div className="cards">
            {products.map((p, id) => {
              const l = p.product.limits;
              return (
                <article key={id} className="card">
                  <h3>{p.product.name}</h3>
                  <dl>
                    <dt>Account</dt><dd>{tokens(l.start)}</dd>
                    <dt>Fee</dt><dd>{tokens(p.product.fee)} XLM</dd>
                    <dt>Trailing drawdown</dt><dd>{l.trail_bps / 100}%</dd>
                    <dt>Daily loss</dt><dd>{l.daily_bps / 100}%</dd>
                    <dt>Markets</dt><dd>{p.product.markets.length}</dd>
                    <dt>Sold</dt><dd>{p.sold}</dd>
                  </dl>
                  <button onClick={() => join(id)} disabled={!signer || !p.active || !!busy}>
                    {p.active ? (signer ? `Join for ${tokens(p.product.fee)} XLM` : "Connect to join") : "Not on sale"}
                  </button>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {signer && accounts.length > 0 && (
        <section>
          <div className="row">
            <h2>Your accounts</h2>
            <div className="tabs">
              {accounts.map((a) => (
                <button key={a.toString()} className={a === selected ? "tab on" : "tab"} onClick={() => setSelected(a)}>
                  #{a.toString()}
                </button>
              ))}
            </div>
          </div>
          {selected !== undefined && (
            <AccountPanel key={selected.toString()} network={network} deployment={deployment} account={selected} signer={signer} />
          )}
        </section>
      )}
    </main>
  );
}
