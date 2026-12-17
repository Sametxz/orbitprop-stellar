"use client";

import { useEffect, useState } from "react";
import { Keypair, ensureFunded, isAccountAddress, rpcServer } from "@orbitprop/sdk";
import { day, short } from "@/lib/format";
import { useSession } from "./Session";
import { Button } from "./Status";
import type { Account, AccountLive } from "./useAccount";

/** Longest access the venue allows, in days of ~5 s ledgers. */
const MAX_DAYS = 30;
const DAY_LEDGERS = 17_280;
const LEDGER_SECS = 5;

/**
 * The one other key that may place and cancel orders on the account: either a
 * key in this browser (one-click trading) or an agent's.
 */
export function Access({ a, live }: { a: Account; live: AccountLive }) {
  const { network, connection } = useSession();
  const [open, setOpen] = useState(false);
  const d = live.delegate;
  const agent = d && !a.oneClick ? d : undefined;
  const ends = useEnd(agent?.until_ledger);

  return (
    <div className="access">
      {connection && !connection.signer.silent && (
        <>
          <p className="small soft">
            {a.oneClick
              ? "One-click trading is on for about a day. Its key can only place and cancel orders."
              : `${a.lapsed ? "One-click trading has run out. " : ""}Every order asks your wallet. One-click trading lets a key in this browser place and cancel orders for a day. It can never move money.${agent ? " It replaces the agent’s key." : ""}`}
          </p>
          <Button className="link" off={a.locked} onClick={() => void a.setOneClick(!a.oneClick)}>
            {a.oneClick ? "Turn it off" : "Turn on one-click trading"}
          </Button>
        </>
      )}
      {open ? (
        <AgentForm
          a={a}
          onClose={() => setOpen(false)}
          prepare={(key) => (network.friendbotUrl ? ensureFunded(network, key).then(() => undefined) : Promise.resolve())}
        />
      ) : agent ? (
        <>
          <p className="small soft">
            The key <span className="mono">{short(agent.key)}</span> may trade this account until {ends ? `about ${ends}` : `ledger ${agent.until_ledger}`}. It can
            place and cancel orders, not claim or move funds.
          </p>
          <Button className="link" off={a.locked} onClick={() => void a.removeAccess()}>
            Remove its access
          </Button>
        </>
      ) : (
        <button type="button" className="link" onClick={() => setOpen(true)}>
          Let an AI agent trade this account
        </button>
      )}
    </div>
  );
}

function AgentForm({ a, onClose, prepare }: { a: Account; onClose: () => void; prepare: (key: string) => Promise<void> }) {
  const { network, connection } = useSession();
  const [key, setKey] = useState("");
  const [days, setDays] = useState(7);
  const [secret, setSecret] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [given, setGiven] = useState(false);
  const typed = key.trim();
  const problem =
    typed && !isAccountAddress(typed)
      ? typed.startsWith("S")
        ? "That is a secret key. Enter the public one, which starts with G."
        : "Enter the agent’s public key: 56 characters, starting with G."
      : typed === connection?.signer.address
        ? "That is your own key. An agent needs one of its own."
        : undefined;

  const make = () => {
    const k = Keypair.random();
    setKey(k.publicKey());
    setSecret(k.secret());
    setCopied(false);
  };

  const shown = secret && (
    <div className="secret">
      <p className="small soft">Its secret key, shown only now and stored nowhere. Save it to a file of its own and start the agent’s MCP server with ORBIT_AGENT_SECRET_FILE set to that file’s path.</p>
      <code className="wrap-any">{secret}</code>
      <button type="button" className="link" onClick={() => void navigator.clipboard.writeText(secret).then(() => setCopied(true), () => undefined)}>
        {copied ? "Copied" : "Copy it"}
      </button>
    </div>
  );
  if (given && secret) {
    return (
      <div className="agent-form">
        <h3>The agent has access.</h3>
        {shown}
        <button type="button" className="btn quiet" onClick={onClose}>
          I have saved its key
        </button>
      </div>
    );
  }

  return (
    <form
      className="agent-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!typed || problem) return;
        void a.giveAccess(typed, Math.min(days * DAY_LEDGERS, MAX_DAYS * DAY_LEDGERS), () => prepare(typed)).then((ok) => ok && (secret ? setGiven(true) : onClose()));
      }}
    >
      <h3>An agent’s access</h3>
      <p className="small soft">
        The agent can place and cancel orders here, so it can also lose this challenge. It cannot claim, move funds or extend its access, and you can
        remove it at any time.{a.oneClick && " It replaces one-click trading."}
      </p>
      <label className="field">
        Agent’s public key
        <input value={key} autoComplete="off" spellCheck={false} placeholder="G…" disabled={a.locked} aria-invalid={!!problem || undefined} onChange={(e) => (setKey(e.target.value), setSecret(undefined))} />
      </label>
      <p className="problem" aria-live="polite">
        {problem}
      </p>
      <Button className="link" off={a.locked} onClick={make}>
        Make a new key for it
      </Button>
      {shown}
      <label className="field">
        Days
        <input type="number" min={1} max={MAX_DAYS} value={days} onChange={(e) => setDays(Math.max(1, Math.min(MAX_DAYS, Math.floor(Number(e.target.value)) || 1)))} />
      </label>
      <Button type="submit" className="btn quiet" off={a.locked || !typed || !!problem}>
        Give it access
      </Button>
      <Button className="link" off={a.locked} onClick={onClose}>
        Close
      </Button>
      {network.friendbotUrl && <p className="small soft">The agent’s key also gets free test XLM for its network fees.</p>}
    </form>
  );
}

/** The day a ledger closes, roughly: ledgers take about five seconds. */
function useEnd(ledger: number | undefined): string | undefined {
  const { network } = useSession();
  const [end, setEnd] = useState<string>();
  useEffect(() => {
    setEnd(undefined);
    if (ledger === undefined) return;
    let on = true;
    rpcServer(network)
      .getLatestLedger()
      .then(
        ({ sequence }) => on && setEnd(day(Math.floor(Date.now() / 1000) + (ledger - sequence) * LEDGER_SECS)),
        () => undefined, // the ledger number is shown instead
      );
    return () => {
      on = false;
    };
  }, [network, ledger]);
  return end;
}
