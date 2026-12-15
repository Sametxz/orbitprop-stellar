"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  OrbitError,
  PropChallenge,
  TxPendingError,
  XLM_FOR_FEES,
  buyWithXlm,
  cannotBuy,
  checkedSigner,
  ensureFunded,
  paymentAsset,
  quoteWithXlm,
  txStatus,
  type Quote,
} from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { short, tokens } from "@/lib/format";
import { HeldText, useHoldings, useSession } from "./Session";
import { TxLink } from "./ui";

/** How often an XLM price on screen is asked again. */
const QUOTE_MS = 20_000;
/** How long to wait for a purchase whose outcome is unknown. */
const PENDING_MS = 90_000;

interface Props {
  plan: { id: number; name: string; fee: bigint; cap: bigint };
  /** The vault could set the reward aside when the page was made. */
  available: boolean;
}

interface Done {
  challenge: bigint;
  swap?: string;
  join?: string;
}

export function Checkout({ plan, available }: Props) {
  const { network, deployment, connection, ready, openWallet } = useSession();
  const asset = paymentAsset(deployment);
  const held = useHoldings();
  const h = held.value;
  const code = `test ${asset.code}`;
  const [pay, setPay] = useState<"asset" | "XLM">();
  const [quote, setQuote] = useState<Quote>();
  const [quoteError, setQuoteError] = useState<string>();
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [swapped, setSwapped] = useState<string>();
  const [done, setDone] = useState<Done>();

  // Pay with the asset if the wallet holds enough of it, else with XLM.
  const enough = !!h && h.asset >= plan.fee;
  const method = !asset.issuer ? "asset" : (pay ?? (h && !enough ? "XLM" : "asset"));
  const missing = h && h.asset < plan.fee ? plan.fee - h.asset : 0n;

  const ask = useCallback(
    async (amount: bigint) => {
      try {
        const q = await quoteWithXlm(network, paymentAsset(deployment), amount);
        setQuote(q);
        setQuoteError(undefined);
        return q;
      } catch (e) {
        setQuoteError(errorText(e));
        return undefined;
      }
    },
    [network, deployment],
  );
  const amount = method === "XLM" && !swapped ? plan.fee : 0n;
  useEffect(() => {
    if (!amount || busy || done) return;
    void ask(amount);
    const t = setInterval(() => document.visibilityState === "visible" && void ask(amount), QUOTE_MS);
    return () => clearInterval(t);
  }, [ask, amount, !!busy, !!done]);

  // Focus the result when it replaces the form.
  const result = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (done) result.current?.focus();
  }, [done]);

  async function fund() {
    if (!connection) return;
    setError(undefined);
    setBusy("Asking for free test XLM…");
    try {
      await ensureFunded(network, connection.signer.address);
      await held.reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(undefined);
    }
  }

  /** Swap XLM for exactly the fee, at a price asked just before. */
  async function swap(): Promise<string | undefined> {
    const { signer } = connection!;
    setBusy("Getting the price…");
    const q = await ask(plan.fee);
    if (!q) return undefined;
    const now = await held.reload();
    const why = now && cannotBuy(now, q);
    if (why) throw new OrbitError("payment", why === "unfunded" ? "Unfunded" : "NotEnoughXlm");
    setBusy(signer.silent ? "Swapping…" : `Approve the swap in ${connection!.wallet.name}…`);
    const hash = await buyWithXlm(network, checkedSigner(signer, network.networkPassphrase), q);
    setSwapped(hash);
    await held.reload();
    return hash;
  }

  async function join(swapHash?: string) {
    const { signer, wallet } = connection!;
    setBusy(signer.silent ? "Buying the challenge…" : `Approve the purchase in ${wallet.name}…`);
    let sent: string | undefined;
    const watched = checkedSigner(signer, network.networkPassphrase, (hash) => {
      sent = hash;
      setBusy("Waiting for the network…");
    });
    const program = new PropChallenge(network, deployment.contracts.prop_challenge.id, watched);
    let challenge: bigint;
    try {
      challenge = await program.join(plan.id);
    } catch (e) {
      if (!(e instanceof TxPendingError)) throw joinError(e, code);
      challenge = await settled(e, program, signer.address);
    }
    setDone({ challenge, swap: swapHash ?? swapped, join: sent });
  }

  /** The outcome of a purchase the RPC lost track of. */
  async function settled(e: TxPendingError, program: PropChallenge, trader: string): Promise<bigint> {
    setBusy("Still waiting for the network…");
    for (const end = Date.now() + PENDING_MS; Date.now() < end; await new Promise((r) => setTimeout(r, 3_000))) {
      const status = await txStatus(network, e.hash).catch(() => "NOT_FOUND" as const);
      if (status === "FAILED") throw new OrbitError("prop_challenge", "TxFailed");
      const id = status === "SUCCESS" ? (await program.challengesOf(trader)).at(-1) : undefined;
      if (id !== undefined) return id;
    }
    throw e;
  }

  async function run(steps: () => Promise<void>) {
    setError(undefined);
    try {
      await steps();
    } catch (e) {
      setError(errorText(e));
      void held.reload();
    } finally {
      setBusy(undefined);
    }
  }

  if (done) {
    return (
      <div className="done">
        <h2 ref={result} tabIndex={-1}>
          Your {plan.name} challenge is open.
        </h2>
        <p className="lead">
          {tokens(plan.cap)} {code} is now set aside for you in the contract. It is the most this challenge can pay you.
        </p>
        <div className="row">
          <Link className="btn" href={`/account/${done.challenge}`}>
            Open the trading account
          </Link>
          <Link className="link" href="/dashboard">
            All your challenges
          </Link>
        </div>
        <dl className="receipt">
          <div>
            <dt>Challenge</dt>
            <dd>#{done.challenge.toString()}</dd>
          </div>
          {done.swap && (
            <div>
              <dt>Swap</dt>
              <dd>
                <TxLink network={network} hash={done.swap} />
              </dd>
            </div>
          )}
          {done.join && (
            <div>
              <dt>Purchase</dt>
              <dd>
                <TxLink network={network} hash={done.join} />
              </dd>
            </div>
          )}
        </dl>
      </div>
    );
  }

  if (!available) {
    return (
      <div className="done">
        <h2>Sold out for now.</h2>
        <p className="lead">
          The contract sells a challenge only while its vault can set the maximum reward aside, and it cannot for this plan right now. Space opens
          when another challenge ends.
        </p>
        <Link className="btn ink" href="/plans">
          See the other plans
        </Link>
      </div>
    );
  }

  const needsFees = !!h?.funded && h.spendableXlm < XLM_FOR_FEES;
  const why = h && quote && method === "XLM" ? cannotBuy(h, quote) : undefined;
  const popup = !!connection?.wallet.popup;
  const canJoin = enough && !needsFees;
  const locked = !!busy || !agreed;

  return (
    <ol className="steps">
      <Step n={1} title="Your wallet" ok={!!connection}>
        {connection ? (
          <>
            <p>
              {connection.wallet.name}, <span className="mono">{short(connection.signer.address)}</span>{" "}
              <button type="button" className="link inline" onClick={openWallet}>
                Change
              </button>
            </p>
            <p className="soft">{h ? <HeldText h={h} /> : (held.error ?? "Reading its balances…")}</p>
            {h && !h.funded && (
              <button type="button" className="btn ink" onClick={fund} disabled={!!busy}>
                Get free test XLM
              </button>
            )}
          </>
        ) : (
          <>
            <p>Connect a wallet set to {network.name}, or use a guest key that this browser makes for you.</p>
            <button type="button" className="btn" onClick={openWallet} disabled={!ready}>
              Connect a wallet
            </button>
          </>
        )}
      </Step>

      <Step n={2} title="How you pay" ok={method === "asset" ? enough : !!quote && !why && !!h}>
        {asset.issuer && (
          <fieldset className="pay">
            <legend className="sr">Pay with</legend>
            <div className="seg cols two">
              {(["asset", "XLM"] as const).map((m) => (
                <label key={m}>
                  <input type="radio" name="pay" value={m} checked={method === m} onChange={() => setPay(m)} disabled={!!busy} />
                  <span>{m === "asset" ? asset.code : "XLM"}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {method === "asset" ? (
          <>
            <p>
              The fee is <b>{tokens(plan.fee)}</b> {code}, paid once.
            </p>
            {connection && h && !enough && (
              <p className="note">
                {asset.issuer ? (
                  <>
                    You need {tokens(missing)} more. Pay with XLM instead, or get {code} from{" "}
                    <a href="https://faucet.circle.com">Circle’s faucet</a>.
                  </>
                ) : (
                  <>You need {tokens(missing)} more.</>
                )}
              </p>
            )}
          </>
        ) : swapped && enough ? (
          <p>
            Swapped. You now hold the fee of {tokens(plan.fee)} {code}. <TxLink network={network} hash={swapped} />
          </p>
        ) : (
          <>
            <p aria-live="polite">
              {quote ? (
                <>
                  <b>{tokens(quote.cost)}</b> XLM buys the fee of {tokens(plan.fee)} {code} right now. The swap never spends more than{" "}
                  {tokens(quote.maxCost)} XLM.
                </>
              ) : (
                (quoteError ?? "Getting the price…")
              )}
            </p>
            {why === "not-enough-xlm" && (
              <p className="note bad">Not enough XLM: the swap and the network fees need about {tokens(quote!.maxCost + XLM_FOR_FEES, 0)} XLM.</p>
            )}
          </>
        )}
        {needsFees && (
          <p className="note bad">Keep at least {tokens(XLM_FOR_FEES)} XLM in the wallet: buying opens an account on chain, which costs about 2 XLM.</p>
        )}
      </Step>

      <Step n={3} title="Sign" ok={false}>
        <label className="check">
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          <span>
            I have read the <Link href="/terms">terms</Link> and the <Link href="/risk">risk notice</Link>. I know that trading is simulated, the
            fee is not refunded and test assets have no value.
          </span>
        </label>
        {method === "XLM" && !(swapped && enough) ? (
          <button
            type="button"
            className="btn"
            disabled={locked || !connection || !h?.funded || !quote || !!why}
            onClick={() =>
              run(async () => {
                const hash = await swap();
                // A wallet with its own window needs a new click for each signature.
                if (hash && !popup) await join(hash);
              })
            }
          >
            {quote ? `Swap about ${tokens(quote.cost)} XLM${popup ? "" : " and buy"}` : "Swap and buy"}
          </button>
        ) : (
          <button type="button" className="btn" disabled={locked || !connection || !canJoin} onClick={() => run(() => join())}>
            Buy for {tokens(plan.fee)} {code}
          </button>
        )}
        {connection && !connection.signer.silent && method === "XLM" && !swapped && (
          <p className="small soft">Two signatures: the swap, then the purchase.</p>
        )}
        <div aria-live="assertive">
          {busy && <p className="note">{busy}</p>}
          {error && <p className="note bad">{error}</p>}
        </div>
      </Step>
    </ol>
  );
}

function Step({ n, title, ok, children }: { n: number; title: string; ok: boolean; children: ReactNode }) {
  return (
    <li className={ok ? "ok" : undefined}>
      <h2 className="t3">
        <span className="n" aria-hidden="true">
          {n}
        </span>
        {title}
      </h2>
      <div>{children}</div>
    </li>
  );
}

/** The token's own refusals arrive as codes that mean something else in the program. */
function joinError(e: unknown, code: string): unknown {
  if (e instanceof OrbitError && (e.code === "BadStage" || e.code === "AccountBehind")) {
    return new Error(`Your wallet does not hold enough ${code}.`);
  }
  return e;
}
