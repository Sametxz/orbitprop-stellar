"use client";

import { useEffect, useMemo, useState } from "react";
import {
  PropChallenge,
  isTestNetwork,
  freighterWallet,
  guestWallet,
  type Deployment,
  type Network,
  type ProductEntry,
  type Signer,
  type Wallet,
} from "@orbitprop/sdk";
import { ChallengePanel } from "./ChallengePanel";
import { errorText, short, tokens } from "@/lib/format";

export function App({ network, deployment }: { network: Network; deployment: Deployment }) {
  const [signer, setSigner] = useState<Signer>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [products, setProducts] = useState<ProductEntry[]>();
  /** The connected trader's challenges, oldest first. */
  const [challenges, setChallenges] = useState<bigint[]>([]);
  const [selected, setSelected] = useState<bigint>();

  const pcId = deployment.contracts.prop_challenge.id;
  const program = useMemo(() => new PropChallenge(network, pcId, signer), [network, pcId, signer]);

  // The guest key needs localStorage, so it is added after mount; the server
  // and the first client render then show the same buttons.
  const [wallets, setWallets] = useState<Wallet[]>(() => [freighterWallet(network)]);
  useEffect(() => {
    if (isTestNetwork(network)) setWallets([guestWallet(network, window.localStorage), freighterWallet(network)]);
  }, [network]);

  useEffect(() => {
    program.products().then(setProducts, (e) => setError(errorText(e)));
  }, [program]);

  async function connect(w: Wallet) {
    setError(undefined);
    setBusy(`Connecting ${w.name}…`);
    try {
      const s = await w.connect();
      // The program indexes challenges by trader; no event history needed.
      const found = await program.challengesOf(s.address);
      setSigner(s);
      setChallenges(found);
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
      const challenge = await program.join(id);
      setChallenges((c) => [...c, challenge]);
      setSelected(challenge);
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
          <a href="/verify">Verify</a>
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
              const r = p.product.rules;
              return (
                <article key={id} className="card">
                  <h3>{p.product.name}</h3>
                  <dl>
                    <dt>Account</dt><dd>{tokens(l.start)}</dd>
                    <dt>Fee</dt><dd>{tokens(p.product.fee)} XLM</dd>
                    <dt>Targets</dt><dd>+{r.p1_bps / 100}% then +{r.p2_bps / 100}%</dd>
                    <dt>Profit split</dt><dd>{r.split_bps / 100}%</dd>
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

      {signer && challenges.length > 0 && (
        <section>
          <div className="row">
            <h2>Your challenges</h2>
            <div className="tabs">
              {challenges.map((a) => (
                <button key={a.toString()} className={a === selected ? "tab on" : "tab"} onClick={() => setSelected(a)}>
                  #{a.toString()}
                </button>
              ))}
            </div>
          </div>
          {selected !== undefined && (
            <ChallengePanel key={selected.toString()} network={network} deployment={deployment} id={selected} signer={signer} />
          )}
        </section>
      )}
    </main>
  );
}
