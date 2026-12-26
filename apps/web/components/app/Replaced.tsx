import { Fragment } from "react";
import type { Bought, Network } from "@ordealprop/sdk";
import { explorer } from "@/lib/explorer";
import { short } from "@/lib/format";

/** Contracts within a sentence, each with its page on the explorer when the network has one. */
export function Contracts({ network, ids }: { network: Network; ids: string[] }) {
  return ids.map((id, i) => {
    const href = explorer(network, "contract", id);
    return (
      <Fragment key={id}>
        {i > 0 && ", "}
        {href ? (
          <a className="mono" href={href}>
            {short(id)}
          </a>
        ) : (
          <span className="mono">{short(id)}</span>
        )}
      </Fragment>
    );
  });
}

/** What an address bought from contracts that newer ones have replaced, as the pages show the current ones only. */
export function OnReplaced({ network, bought }: { network: Network; bought: Bought[] }) {
  const n = bought.reduce((a, b) => a + b.challenges, 0);
  if (n === 0) return null;
  return (
    <p className="soft small after">
      This address has {n === 1 ? "one challenge" : `${n} challenges`} on contracts that newer ones have replaced:{" "}
      <Contracts network={network} ids={bought.map((b) => b.program)} />. {n === 1 ? "Its rules and its reserve" : "Their rules and their reserves"} stay
      as they were, but this site shows only the current contracts.
    </p>
  );
}
