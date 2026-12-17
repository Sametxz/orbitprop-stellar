"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { holdings, paymentAsset, pickRpc, type Deployment, type Holdings, type Network } from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { explorer } from "@/lib/explorer";
import { short, tokens } from "@/lib/format";
import { connectWallet, forgetWallet, guestSecret, restoreWallet, walletOptions, type Connection, type WalletOption } from "@/lib/wallets";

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

/** Least time between two looks for another RPC. */
const RECONNECT_MS = 20_000;

const Ctx = createContext<Session | undefined>(undefined);

export function useSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}

/** Network, deployment and wallet for every page of the app, with the wallet dialog. */
export function SessionProvider({ network: given, deployment, children }: { network: Network; deployment: Deployment; children: ReactNode }) {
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
  const openWallet = useCallback(() => dialog.current?.showModal(), []);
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
      {children}
      <dialog ref={dialog} className="on-light wallet" aria-labelledby="wallet-title" onClick={(e) => e.target === dialog.current && close()}>
        {connection ? (
          <Connected
            connection={connection}
            onClose={close}
            onDisconnect={() => {
              forgetWallet(network);
              setConnection(undefined);
              close();
            }}
          />
        ) : (
          <Choose
            onConnected={(c) => {
              setConnection(c);
              close();
            }}
            onClose={close}
          />
        )}
      </dialog>
    </Ctx>
  );
}

function Choose({ onConnected, onClose }: { onConnected: (c: Connection) => void; onClose: () => void }) {
  const { network } = useSession();
  const [busy, setBusy] = useState<WalletOption>();
  const [error, setError] = useState<string>();
  async function choose(w: WalletOption) {
    setError(undefined);
    setBusy(w);
    try {
      onConnected(await connectWallet(network, w.id));
    } catch (e) {
      setError(errorText(e, true));
    } finally {
      setBusy(undefined);
    }
  }
  return (
    <>
      <h2 id="wallet-title">Connect a wallet</h2>
      <p>Connecting only shares your address. A wallet asks you before every transaction; a guest key signs by itself. So far we have tested this site with the guest key only, not with the other wallets installed.</p>
      <ul className="wallets">
        {walletOptions(network).map((w) => (
          <li key={w.id}>
            <button type="button" onClick={() => choose(w)} disabled={!!busy}>
              <b>{w.name}</b>
              <span>{busy?.id === w.id ? (w.id === "guest" ? "Making a key and asking for test XLM…" : "Waiting for the wallet…") : w.about}</span>
            </button>
          </li>
        ))}
      </ul>
      {error && (
        <p className="note bad" role="alert">
          {error}
        </p>
      )}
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

/** What the connected address holds; `reload` after something changed it. */
export function useHoldings(): { value?: Holdings; error?: string; reload: () => Promise<Holdings | undefined> } {
  const { network, deployment, connection } = useSession();
  const address = connection?.signer.address;
  const [value, setValue] = useState<Holdings>();
  const [error, setError] = useState<string>();
  const current = useRef(address);
  current.current = address;
  const reload = useCallback(async () => {
    if (!address) return undefined;
    // A slow answer about the last wallet must not show under the next one.
    const still = () => current.current === address;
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
    void reload();
  }, [reload]);
  return { value, error, reload };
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
