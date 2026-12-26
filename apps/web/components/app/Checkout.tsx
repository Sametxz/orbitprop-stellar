"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  OrdealError,
  PropChallenge,
  TxPendingError,
  XLM_FOR_FEES,
  buyWithXlm,
  cannotBuy,
  checkedSigner,
  ensureFunded,
  holdings,
  paymentAsset,
  quoteWithXlm,
  txResult,
  txStatus,
  type Quote,
} from "@ordealprop/sdk";
import { errorText } from "@/lib/errors";
import { dropPurchase, keepPurchase, keptPurchase, type Underway } from "@/lib/purchase";
import { settle } from "@/lib/settle";
import { short, tokens } from "@/lib/format";
import { stopWaiting } from "@/lib/wallets";
import { HeldText, useHoldings, useSession } from "./Session";
import { TxLink } from "./ui";

/** How often an XLM price on screen is asked again. */
const QUOTE_MS = 20_000;
/** How often the balance is read again while the fee is not in the wallet. */
const BALANCE_MS = 10_000;
/** Times the balance is read again after a swap, a second apart: one RPC node may lag another. */
const BALANCE_READS = 10;

const UNKNOWN = "Still waiting for the network to say what became of what you signed. This can take three minutes; do not pay again…";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Props {
  plan: { id: number; name: string; fee: bigint; cap: bigint };
  /** The vault could set the reward aside when the page was made. */
  available: boolean;
}

interface Done {
  challenge: bigint;
  swap?: string;
  join?: string;
  /** Signed before this page was loaded, perhaps for another plan. */
  earlier?: boolean;
}

/** One form per address: prices, balances and receipts of one wallet say nothing about another. */
export function Checkout(props: Props) {
  const { connection } = useSession();
  const [agreed, setAgreed] = useState(false);
  return <Form key={connection?.signer.address ?? "none"} {...props} agreed={agreed} setAgreed={setAgreed} />;
}

function Form({ plan, available, agreed, setAgreed }: Props & { agreed: boolean; setAgreed: (on: boolean) => void }) {
  const { network, deployment, connection, ready, openWallet, reconnect } = useSession();
  const asset = paymentAsset(deployment);
  const held = useHoldings();
  const h = held.value;
  const code = `test ${asset.code}`;
  const [pay, setPay] = useState<"asset" | "XLM">();
  const [quote, setQuote] = useState<Quote>();
  const [quoteError, setQuoteError] = useState<string>();
  const [soldOut, setSoldOut] = useState(!available);
  const [busy, setBusy] = useState<string>();
  /** The wallet is asked right now. */
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string>();
  const [swapped, setSwapped] = useState<string>();
  const [done, setDone] = useState<Done>();

  // A wallet that holds the fee pays with it; otherwise XLM is the quick way.
  const enough = !!h && h.asset >= plan.fee;
  const method = !asset.issuer || enough ? "asset" : (pay ?? (h ? "XLM" : "asset"));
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

  // What is missing may be on its way, from a faucet or an exchange.
  const lacking = !!h && !enough && !busy && !done;
  const { reload } = held;
  useEffect(() => {
    if (!lacking) return;
    const t = setInterval(() => document.visibilityState === "visible" && void reload(), BALANCE_MS);
    return () => clearInterval(t);
  }, [lacking, reload]);

  /** What became of a transaction. The page moves to another RPC if this one does not answer. */
  const at = useRef(network);
  at.current = network;
  const outcomeOf = (hash: string, expiresAt: number) =>
    settle(() =>
      txStatus(at.current, hash, expiresAt).catch((e: unknown) => {
        reconnect();
        throw e;
      }),
    );

  // Signed before the page was reloaded or left: what became of it comes first, and nothing is sold meanwhile.
  const address = connection?.signer.address;
  const resumed = useRef(false);
  useEffect(() => {
    const kept = address && !resumed.current ? keptPurchase(localStorage, network, address) : undefined;
    if (!kept) return;
    resumed.current = true;
    void run(async () => {
      setBusy(UNKNOWN);
      const outcome = await outcomeOf(kept.hash, kept.expiresAt);
      if (outcome !== "SUCCESS") throw new Error("What you signed before this page was loaded did not go through, so nothing was bought. Try again.");
      if (kept.step === "join") setDone({ challenge: await opened(kept.hash), join: kept.hash, earlier: true });
      else if (kept.plan === plan.id) setSwapped(kept.hash);
      await reload();
    });
  }, [address, network]);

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
      setError(errorText(e, true));
    } finally {
      setBusy(undefined);
    }
  }

  /** Stop before anything is paid if the contract would refuse the sale now. */
  async function checkOnSale() {
    const program = new PropChallenge(network, deployment.contracts.prop_challenge.id);
    const [vault, { active }] = await Promise.all([program.vault(), program.product(plan.id)]);
    if (active && vault.free + plan.fee >= plan.cap) return;
    if (active) setSoldOut(true);
    throw new OrdealError("prop_challenge", active ? "InsufficientLiquidity" : "ProductInactive");
  }

  /** The wallet's signer for one step: the page says when it is asked, and keeps what it signed until its outcome is known. */
  function watched(step: Underway["step"], says: { silent: string; asks: string; sent: string }, onHash?: (hash: string) => void) {
    const { signer } = connection!;
    return checkedSigner(signer, network.networkPassphrase, {
      asks: () => {
        setBusy(signer.silent ? says.silent : says.asks);
        setAsking(!signer.silent);
      },
      signed: (hash, expiresAt) => {
        keepPurchase(localStorage, network, signer.address, { plan: plan.id, step, hash, expiresAt });
        setAsking(false);
        setBusy(says.sent);
        onHash?.(hash);
      },
    });
  }

  /** Swap XLM for exactly the fee, unless the wallet holds it by now. */
  async function swap(): Promise<string | undefined> {
    const { signer } = connection!;
    const agreedCost = quote!.maxCost;
    setBusy("Checking the price and your balance…");
    const [now, q] = await Promise.all([
      holdings(network, asset, signer.address),
      quoteWithXlm(network, asset, plan.fee),
      checkOnSale(),
    ]);
    if (now.asset >= plan.fee) {
      await held.reload();
      return undefined;
    }
    if (swapped) throw new Error("The swap landed, but the RPC does not show the balance yet. Wait a moment and press the button again.");
    if (q.cost > agreedCost) {
      setQuote(q);
      throw new Error(`The price went up while you read: the fee now costs ${tokens(q.cost)} XLM. Press the button again if that is fine.`);
    }
    const why = cannotBuy(now, q);
    if (why) throw new OrdealError("payment", why === "unfunded" ? "Unfunded" : "NotEnoughXlm");
    const by = watched("swap", { silent: "Swapping…", asks: `Approve the swap in ${connection!.wallet.name}…`, sent: "Swapping…" });
    let hash: string;
    try {
      // Never above the limit shown when the button was pressed.
      hash = await buyWithXlm(network, by, q.maxCost > agreedCost ? { ...q, maxCost: agreedCost } : q);
    } catch (e) {
      if (!(e instanceof TxPendingError)) throw e;
      hash = e.hash;
      setBusy(UNKNOWN);
      const outcome = await outcomeOf(e.hash, e.expiresAt);
      if (outcome !== "SUCCESS") throw new OrdealError("payment", outcome === "EXPIRED" ? "TxExpired" : "TxFailed");
    }
    setSwapped(hash);
    for (let i = 0; i < BALANCE_READS; i++) {
      if (((await held.reload())?.asset ?? 0n) >= plan.fee) break;
      await sleep(1_000);
    }
    return hash;
  }

  async function join(swapHash?: string) {
    setBusy("Preparing the purchase…");
    let sent: string | undefined;
    const by = watched(
      "join",
      { silent: "Buying the challenge…", asks: `Approve the purchase in ${connection!.wallet.name}…`, sent: "Waiting for the network…" },
      (hash) => (sent = hash),
    );
    const program = new PropChallenge(network, deployment.contracts.prop_challenge.id, by);
    let challenge: bigint;
    try {
      challenge = await program.join(plan.id, { fee: plan.fee, token: deployment.contracts.prop_challenge.token });
    } catch (e) {
      if (!(e instanceof TxPendingError)) throw joinError(e, code, plan.fee);
      setBusy(UNKNOWN);
      const outcome = await outcomeOf(e.hash, e.expiresAt);
      if (outcome !== "SUCCESS") throw new OrdealError("prop_challenge", outcome === "EXPIRED" ? "TxExpired" : "TxFailed");
      challenge = await opened(e.hash);
    }
    setDone({ challenge, swap: swapHash ?? swapped, join: sent });
  }

  /** The challenge that a purchase opened, as its own transaction says: a list read from a node that is behind would still end with an older one. */
  async function opened(hash: string): Promise<bigint> {
    const id = await txResult(at.current, hash).catch(() => undefined);
    if (typeof id !== "bigint") throw new Error("The purchase landed. Open your dashboard to find the challenge.");
    return id;
  }

  async function run(steps: () => Promise<void>) {
    setError(undefined);
    try {
      await steps();
    } catch (e) {
      setError(errorText(e, true));
      void held.reload();
    } finally {
      // What was signed has landed, or never will.
      if (address) dropPurchase(localStorage, network, address);
      setAsking(false);
      setBusy(undefined);
    }
  }

  if (done) {
    return (
      <div className="done">
        <h2 ref={result} tabIndex={-1}>
          {done.earlier ? "The challenge you had bought is open." : `Your ${plan.name} challenge is open.`}
        </h2>
        <p className="lead">
          {done.earlier
            ? "You signed for it before this page was loaded, and it went through. You paid its fee once."
            : `${tokens(plan.cap)} ${code} is now set aside for you in the contract. It is the most this challenge can pay you.`}
        </p>
        <div className="row">
          <Link className="btn" href={`/account/${done.challenge}`}>
            Open the trading account
          </Link>
          <Link className="link" href="/dashboard">
            All your challenges
          </Link>
          {done.earlier && (
            <button type="button" className="link" onClick={() => setDone(undefined)}>
              Buy another one
            </button>
          )}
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

  // Not over a purchase that is being followed: it may be the one that took the last place.
  if (soldOut && !swapped && !busy) {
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
              <button type="button" className="link inline" onClick={openWallet} disabled={!!busy}>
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
                  <input type="radio" name="pay" value={m} checked={method === m} onChange={() => setPay(m)} disabled={!!busy || (enough && m === "XLM")} />
                  <span>{m === "asset" ? asset.code : "XLM"}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {method === "asset" ? (
          <>
            <p>
              The fee is <b>{tokens(plan.fee)}</b> {code}, paid once.{enough && !swapped && " Your wallet holds it."}
            </p>
            {swapped && (
              <p>
                Swapped. You now hold the fee. <TxLink network={network} hash={swapped} />
              </p>
            )}
            {connection && h && !enough && (
              <p className="note">
                {asset.issuer ? (
                  <>
                    You need {tokens(missing)} more. Paying with XLM is the quick way.{" "}
                    <a href="https://faucet.circle.com" target="_blank" rel="noreferrer">
                      Circle’s faucet
                    </a>{" "}
                    gives 20 {code} every two hours{h.trusted ? "." : `, but only to a wallet that has added ${code} to its assets. Paying with XLM adds it.`}
                  </>
                ) : (
                  <>You need {tokens(missing)} more.</>
                )}
              </p>
            )}
          </>
        ) : (
          <>
            <p aria-live="polite">
              {quote ? (
                <>
                  <b>{tokens(quote.cost)}</b> XLM buys the fee of {tokens(plan.fee)} {code} right now. The swap never spends more than{" "}
                  {tokens(quote.maxCost)} XLM.{quoteError && ` ${quoteError}`}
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
          <p className="note bad">Keep at least {tokens(XLM_FOR_FEES)} XLM in the wallet: buying opens an account on chain, which costs about 3 XLM, and every order has a network fee.</p>
        )}
      </Step>

      <Step n={3} title="Sign" ok={false}>
        <label className="check">
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          <span>
            I have read the{" "}
            <Link href="/terms" target="_blank">
              terms
            </Link>{" "}
            and the{" "}
            <Link href="/risk" target="_blank">
              risk notice
            </Link>
            . I know that trading is simulated, the
            fee is not refunded and test assets have no value.
          </span>
        </label>
        {method === "XLM" ? (
          <button
            type="button"
            className="btn"
            disabled={locked || !connection || !h?.funded || !quote || !!why}
            onClick={() =>
              run(async () => {
                const hash = await swap();
                // A wallet with its own window needs a new click for each signature.
                if (!popup) await join(hash);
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
          {busy && (
            <p className="note">
              {busy}{" "}
              {asking && (
                <button type="button" className="link inline" onClick={stopWaiting}>
                  Stop waiting
                </button>
              )}
            </p>
          )}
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

function joinError(e: unknown, code: string, fee: bigint): unknown {
  if (!(e instanceof OrdealError)) return e;
  // The token's own refusals: #10 is too little of it, #13 no trustline to it.
  if (e.code === "CalledContractFailed" && /#1[03]\b/.test(e.detail ?? "")) return new Error(`Your wallet does not hold enough ${code}.`);
  if (e.code === "AsksForMore") {
    return new Error(`The contract asks for something other than the ${tokens(fee)} ${code} shown here, so nothing was signed. Reload the page to see what it asks now.`);
  }
  return e;
}
