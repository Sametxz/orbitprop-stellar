"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { accountHistory, type HistoryRead } from "@ordealprop/sdk";
import { errorText } from "@/lib/errors";
import { useSession } from "./Session";

/** How long to wait before a failed read of the history is tried again. */
const RETRY_MS = 5_000;

export interface HistoryReading {
  h?: HistoryRead;
  /** The history was read for the account's newest state. */
  current: boolean;
  error?: string;
  /** Read it once more: a node that is behind can miss what the state already shows. */
  again: () => void;
}

/** An account's fills and trades, read on whenever `version` changes: it stands for everything that may add one. */
export function useHistory(account: bigint | undefined, version: string): HistoryReading {
  const { network, deployment } = useSession();
  const [round, setRound] = useState(0);
  const key = `${account}|${version}|${round}`;
  const [read, setRead] = useState<{ account: bigint; key: string; h: HistoryRead }>();
  const [failed, setFailed] = useState<{ key: string; text: string; n: number }>();
  const attempt = failed?.key === key ? failed.n : 0;
  // Each read goes on from the one before; the events of another account are of no use to it.
  const last = useRef(read);
  last.current = read;
  const reading = useRef(false);
  useEffect(() => {
    if (account === undefined) return;
    let on = true;
    const t = setTimeout(
      () => {
        reading.current = true;
        // After a failure from the start: the RPC forgets a place to go on from after a week.
        const before = !attempt && last.current?.account === account ? last.current.h : undefined;
        accountHistory(network, deployment, account, before)
          .then(
            (h) => {
              if (!on) return;
              setRead({ account, key, h });
              setFailed(undefined);
            },
            (e) => on && setFailed({ key, text: errorText(e), n: attempt + 1 }),
          )
          .finally(() => on && (reading.current = false));
      },
      attempt ? RETRY_MS : 0,
    );
    return () => {
      on = false;
      reading.current = false;
      clearTimeout(t);
    };
  }, [network, deployment, account, key, attempt]);
  // One under way is not started over.
  const again = useCallback(() => {
    if (!reading.current) setRound((n) => n + 1);
  }, []);
  // The fills of the phase before are of another account.
  const h = read?.account === account ? read?.h : undefined;
  return { h, current: !!h && read?.key === key, error: failed?.key === key ? failed.text : undefined, again };
}
