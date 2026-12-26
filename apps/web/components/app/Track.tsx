import type { Product } from "@ordealprop/sdk";
import { tokens } from "@/lib/format";
import { along, span, type Standing } from "@/lib/standing";

/**
 * An account on one line: the loss floor filled in on the left, the target a
 * tick on the right, and its equity a dot between them.
 */
export function Track({ product, s }: { product: Product; s: Standing }) {
  const { lo, hi } = span(product, s);
  const pct = (v: bigint) => `${along(v, lo, hi)}%`;
  const text = `Equity ${tokens(s.equity)}. The challenge ends below ${tokens(s.floor)}.${s.target === undefined ? "" : ` ${s.targetName} at ${tokens(s.target)}.`}`;
  return (
    <div className="track" role="img" aria-label={text}>
      <div className="line">
        <i className="lost" style={{ width: pct(s.floor) }} />
        <i className="tick" style={{ left: pct(s.start) }} />
        {s.target !== undefined && <i className="tick goal" style={{ left: pct(s.target) }} />}
        <i className="at" style={{ left: pct(s.equity) }} />
      </div>
      <div className="ends">
        <span>
          Ends below <b>{tokens(s.floor)}</b>
        </span>
        {s.target !== undefined && (
          <span>
            {s.targetName} <b>{tokens(s.target)}</b>
          </span>
        )}
      </div>
    </div>
  );
}
