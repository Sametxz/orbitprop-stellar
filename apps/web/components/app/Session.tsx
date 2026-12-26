"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { holdings, paymentAsset, pickRpc, type Deployment, type Holdings, type Network } from "@ordealprop/sdk";
import { errorText } from "@/lib/errors";
import { explorer } from "@/lib/explorer";
import { readKept } from "@/lib/kept";
import { short, tokens } from "@/lib/format";
import { WalletMissing, connectWallet, forgetWallet, guestSecret, rememberWallet, restoreWallet, stopWaiting, walletOptions, type Connection, type WalletOption } from "@/lib/wallets";

interface Session {
  network: Network;
  deployment: Deployment;
  /** The connected wallet. */
  connection?: Connection;
  /** The browser has been asked for the wallet used last time. */
  ready: boolean;
  /** Show the wallet dialog: to connect, or to see the connected wallet. */
  openWallet(): void;
  /** The RPC stopped answering: look for one that does. */
  reconnect(): void;
}

/** What the connected address holds; `reload` after something changed it. */
interface Held {
  value?: Holdings;
  error?: string;
  reload: () => Promise<Holdings | undefined>;
}

const Ctx = createContext<Session | undefined>(undefined);
const HeldCtx = createContext<Held>({ reload: async () => undefined });

/** How often a balance that could not be read is asked again. */
const AGAIN_MS = 10_000;
/** Least time between two looks for another RPC. */
const RECONNECT_MS = 20_000;

export function useSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}

/** Network, deployment and wallet for every page of the app, with the wallet dialog. */
export function SessionProvider({ network: given, deployment: read, children }: { network: Network; deployment: Deployment; children: ReactNode }) {
  const deployment = useMemo(() => ({ ...read, kept: readKept }), [read]);
  // The server chose an RPC that answered as the page was made. An open page outlives that.
  const [network, setNetwork] = useState(given);
  const looked = useRef(-Infinity);
  const reconnect = useCallback(() => {
    if (!given.rpcFallbackUrls?.length || performance.now() - looked.current < RECONNECT_MS) return;
    looked.current = performance.now();
    void pickRpc(given).then((found) => setNetwork((now) => (now.rpcUrl === found.rpcUrl ? now : found)));
  }, [given]);
  const [connection, setConnection] = useState<Connection>();
  const [ready, setReady] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const held = useReading(network, deployment, connection?.signer.address, reconnect);
  const { reload } = held;
  const openWallet = useCallback(() => {
    dialog.current?.showModal();
    void reload();
  }, [reload]);
  const restoring = useRef(false);

  useEffect(() => {
    if (restoring.current) return;
    restoring.current = true;
    restoreWallet(network)
      .then((c) => {
        if (c) setConnection(c);
        else if (new URLSearchParams(location.search).has("connect")) openWallet();
      })
      .catch((e) => console.error("wallet", e))
      .finally(() => setReady(true));
  }, [network, openWallet]);

  const session = useMemo(() => ({ network, deployment, connection, ready, openWallet, reconnect }), [network, deployment, connection, ready, openWallet, reconnect]);
  const close = () => dialog.current?.close();
  return (
    <Ctx value={session}>
      <HeldCtx value={held}>
        {children}
        <dialog
          ref={dialog}
          className="on-light wallet"
          aria-labelledby="wallet-title"
          onClick={(e) => e.target === dialog.current && close()}
          // A wallet that has not answered by now connects nothing any more.
          onClose={() => !connection && stopWaiting()}
        >
          {connection ? (
            <Connected
              connection={connection}
              onClose={close}
              onDisconnect={() => {
                // What it signs from now on is not sent.
                stopWaiting();
                forgetWallet(network);
                setConnection(undefined);
                close();
              }}
            />
          ) : (
            <Choose
              onConnected={(c) => {
                rememberWallet(network, c);
                setConnection(c);
                close();
              }}
              onClose={close}
            />
          )}
        </dialog>
      </HeldCtx>
    </Ctx>
  );
}

const intoView = (el: HTMLElement | null) => el?.scrollIntoView({ block: "nearest" });

function Choose({ onConnected, onClose }: { onConnected: (c: Connection) => void; onClose: () => void }) {
  const { network } = useSession();
  const [busy, setBusy] = useState<WalletOption>();
  /** Why it did not work, told under the wallet it is about. */
  const [failed, setFailed] = useState<{ id: string; text: string; missing: boolean }>();
  async function choose(w: WalletOption) {
    if (busy) return;
    setFailed(undefined);
    setBusy(w);
    try {
      onConnected(await connectWallet(network, w.id));
    } catch (e) {
      setFailed({ id: w.id, text: errorText(e, true), missing: e instanceof WalletMissing });
    } finally {
      setBusy(undefined);
    }
  }
  return (
    <>
      <h2 id="wallet-title">Connect a wallet</h2>
      <p>Connecting only shares your address. A wallet asks you before every transaction; a guest key signs by itself. We have tested the other wallets only with stand-ins that answer as they do, not with the wallets themselves.</p>
      <ul className="wallets">
        {walletOptions(network).map((w) => (
          <li key={w.id}>
            {/* Not disabled while one is asked: that would take the keyboard's place away. */}
            <button type="button" onClick={() => void choose(w)} aria-disabled={!!busy || undefined}>
              <b>{w.name}</b>
              <span>{busy?.id === w.id ? (w.id === "guest" ? "Making a key and asking for test XLM…" : "Waiting for the wallet…") : w.about}</span>
            </button>
            {busy?.id === w.id && w.id !== "guest" && (
              <button type="button" className="link" onClick={stopWaiting}>
                Stop waiting
              </button>
            )}
            {failed?.id === w.id && (
              <p className="note bad" role="alert" ref={intoView}>
                {failed.text}{" "}
                {failed.missing && w.url && (
                  <a href={w.url} target="_blank" rel="noreferrer">
                    Get {w.name}
                  </a>
                )}
              </p>
            )}
          </li>
        ))}
      </ul>
      <div className="row">
        <button className="btn ink" type="button" onClick={onClose}>
          Close
        </button>
        <span className="small soft">Set your wallet to {network.name === "testnet" ? "testnet" : `the ${network.name} network`}.</span>
      </div>
    </>
  );
}

function Connected({ connection, onClose, onDisconnect }: { connection: Connection; onClose: () => void; onDisconnect: () => void }) {
  const { network } = useSession();
  const { signer, wallet } = connection;
  const held = useHoldings();
  const [copied, setCopied] = useState<"address" | "secret">();
  const copy = (what: "address" | "secret", text: string) =>
    navigator.clipboard.writeText(text).then(
      () => setCopied(what),
      () => setCopied(undefined),
    );
  const secret = wallet.id === "guest" ? guestSecret(network) : undefined;
  const page = explorer(network, "account", signer.address);
  return (
    <>
      <h2 id="wallet-title">{wallet.name}</h2>
      <p className="mono wrap-any">{signer.address}</p>
      <p>{held.value ? <HeldText h={held.value} /> : held.error ? held.error : "Reading its balances…"}</p>
      <div className="row links">
        <button type="button" className="link" onClick={() => copy("address", signer.address)}>
          {copied === "address" ? "Copied" : "Copy address"}
        </button>
        <Link className="link" href={`/trader/${signer.address}`} onClick={onClose}>
          Public record
        </Link>
        {page && (
          <a className="link" href={page}>
            Stellar Expert
          </a>
        )}
      </div>
      {secret && (
        <>
          <p className="small">
            This key lives only in this browser. Copy its secret to keep your challenges if you clear the browser’s data. Anyone with the secret
            controls the address.
          </p>
          <button type="button" className="link" onClick={() => copy("secret", secret)}>
            {copied === "secret" ? "Secret copied" : "Copy the secret key"}
          </button>
        </>
      )}
      <div className="row">
        <button className="btn ink" type="button" onClick={onClose}>
          Close
        </button>
        <button className="link" type="button" onClick={onDisconnect}>
          Disconnect
        </button>
      </div>
    </>
  );
}

export function HeldText({ h }: { h: Holdings }) {
  const { deployment } = useSession();
  const asset = paymentAsset(deployment);
  if (!h.funded) return <>This address has no XLM yet, so the network does not know it.</>;
  return asset.issuer ? (
    <>
      {tokens(h.asset)} test {asset.code} and {tokens(h.xlm)} test XLM
    </>
  ) : (
    <>{tokens(h.xlm)} test XLM</>
  );
}

/** What the connected address holds: one reading for the whole page, so that no two places of it say different things. */
export const useHoldings = (): Held => useContext(HeldCtx);

function useReading(network: Network, deployment: Deployment, address: string | undefined, reconnect: () => void): Held {
  const [value, setValue] = useState<Holdings>();
  const [error, setError] = useState<string>();
  const current = useRef(address);
  current.current = address;
  const asked = useRef(0);
  const reload = useCallback(async () => {
    if (!address) return undefined;
    const n = ++asked.current;
    // A slow answer about the last wallet must not show under the next one, nor an old balance over a newer one.
    const still = () => current.current === address && asked.current === n;
    try {
      const h = await holdings(network, paymentAsset(deployment), address);
      if (still()) {
        setValue(h);
        setError(undefined);
      }
      return h;
    } catch (e) {
      if (still()) setError(errorText(e));
      return undefined;
    }
  }, [network, deployment, address]);
  useEffect(() => {
    setValue(undefined);
    setError(undefined);
    void reload();
  }, [reload]);
  // Again when the reader comes back, perhaps from a faucet, and until a node answers.
  const visible = useCallback(() => document.visibilityState === "visible" && void reload(), [reload]);
  useEffect(() => {
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, [visible]);
  useEffect(() => {
    if (!error) return;
    const again = () => {
      reconnect();
      visible();
    };
    const t = setInterval(again, AGAIN_MS);
    return () => clearInterval(t);
  }, [error, visible, reconnect]);
  return useMemo(() => ({ value, error, reload }), [value, error, reload]);
}

/** In the navigation bar: connect, or the connected address. */
export function WalletButton() {
  const { connection, ready, openWallet } = useSession();
  return (
    <button type="button" className="btn ink connect" onClick={openWallet} disabled={!ready}>
      {connection ? <span className="mono">{short(connection.signer.address)}</span> : "Connect wallet"}
    </button>
  );
}
