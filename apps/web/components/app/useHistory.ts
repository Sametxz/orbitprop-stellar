"use client";

import { useEffect, useState } from "react";
import { accountHistory, type AccountHistory } from "@orbitprop/sdk";
import { errorText } from "@/lib/errors";
import { useSession } from "./Session";

/** How long to wait before a failed read of the history is tried again. */
const RETRY_MS = 5_000;

export interface HistoryReading {
  h?: AccountHistory;
  /** The history is as new as the account's state. */
  current: boolean;
  error?: string;
}

/** An account's fills and trades, read again whenever `version` changes: it stands for everything that may add one. */
export function useHistory(account: bigint | undefined, version: string): HistoryReading {
  const { network, deployment } = useSession();
  const key = `${account}|${version}`;
  const [read, setRead] = useState<{ account: bigint; key: string; h: AccountHistory }>();
  const [failed, setFailed] = useState<{ key: string; text: string; n: number }>();
  const attempt = failed?.key === key ? failed.n : 0;
  useEffect(() => {
    if (account === undefined) return;
    let on = true;
    const t = setTimeout(
      () =>
        void accountHistory(network, deployment, account).then(
          (h) => {
            if (!on) return;
            setRead({ account, key, h });
            setFailed(undefined);
          },
          (e) => on && setFailed({ key, text: errorText(e), n: attempt + 1 }),
        ),
      attempt ? RETRY_MS : 0,
    );
    return () => {
      on = false;
      clearTimeout(t);
    };
  }, [network, deployment, account, key, attempt]);
  // The fills of the phase before are of another account.
  const h = read?.account === account ? read?.h : undefined;
  return { h, current: !!h && read?.key === key, error: failed?.key === key ? failed.text : undefined };
}
