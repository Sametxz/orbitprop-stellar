import type { CSSProperties, ReactNode } from "react";
import { claimGap, leverageGroups, percent, type Plan } from "@/lib/catalog";
import { label, moonOf, whole } from "./view";

const d = (px: number) => ({ "--d": `${px}px` }) as CSSProperties;

/** The configurator: choose a size, read its terms, go to its checkout. `data-v` marks what the script rewrites. */
export function Sizes({ sizes, sprint, first, largest, code }: { sizes: Plan[]; sprint?: Plan; first: Plan; largest: bigint; code: string }) {
  const { limits: l, rules: r, fee } = first.product;
  const [high, low] = leverageGroups(first.product);
  const share = (bps: number) => whole((l.start * BigInt(bps)) / 10_000n);
  const row = (key: string, name: ReactNode, pct: string, bps: number) => (
    <tr>
      <th scope="row">{name}</th>
      <td data-v={`${key}%`}>{pct}</td>
      <td data-v={key}>{share(bps)}</td>
    </tr>
  );
  const asset = `test ${code}`;
  return (
    <section id="sizes" className="on-light">
      <div className="nightside" aria-hidden="true">
        <canvas id="nightside" />
      </div>
      <div className="wrap sizes-grid">
        <div className="free">
          <h2>{sizes.length > 1 ? `Choose an account from ${label(sizes[0]!)} to ${label(sizes.at(-1)!)}.` : "Choose an account."}</h2>
          <fieldset>
            <legend className="sr">Account size</legend>
            <div className="moons" id="moons">
              <i className="ring" id="ring" />
              {sizes.map((p, i) => (
                <label key={p.id}>
                  <input type="radio" name="size" value={label(p)} defaultChecked={p === first} />
                  <span className={i % 2 ? "moon tan" : "moon"} style={d(moonOf(p.cap, largest))}>
                    <canvas />
                  </span>
                  <span className="name">{label(p)}</span>
                </label>
              ))}
            </div>
            <p className="small soft cap">Area shows the maximum reward.</p>
            {sprint && (
              <label className="sprint">
                <input type="radio" name="size" value={label(sprint)} defaultChecked={sprint === first} />
                <span className="pip">
                  <i className="moon" id="sprintmoon" style={d(moonOf(sprint.cap, largest))} />
                </span>
                <span className="what1">
                  <b>Sprint (demo)</b>
                  <span>
                    A {whole(sprint.product.limits.start)} simulated account for trying the flow. Demo prices every 10 seconds. Fee{" "}
                    {whole(sprint.product.fee)}, maximum reward {whole(sprint.cap)} {asset}.
                  </span>
                </span>
              </label>
            )}
          </fieldset>
          <table className="terms">
            <caption className="sr">Terms of the selected challenge</caption>
            <colgroup>
              <col />
              <col />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Rule</th>
                <th scope="col">%</th>
                <th scope="col">
                  <span className="wide">Amount in {asset}</span>
                  <span className="narrow">Test {code}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr className="fee">
                <th scope="row">One-time fee</th>
                <td />
                <td data-v="fee">{whole(fee)}</td>
              </tr>
              {row("p1", "Phase 1 target", `+${percent(r.p1_bps)}`, r.p1_bps)}
              {row(
                "p2",
                <>
                  Phase 2 target<span className="wide">, on a new account</span>
                </>,
                `+${percent(r.p2_bps)}`,
                r.p2_bps,
              )}
              {row("daily", "Daily loss limit (first day)", percent(l.daily_bps), l.daily_bps)}
              {row(
                "loss",
                <>
                  <span className="wide">Max loss, trailing (at the start)</span>
                  <span className="narrow">Trailing max loss (start)</span>
                </>,
                percent(l.trail_bps),
                l.trail_bps,
              )}
              <tr>
                <th scope="row">Your share of profit</th>
                <td>{percent(r.split_bps)}</td>
                <td className="pair">
                  <span>
                    up to <span data-v="max">{whole(first.cap)}</span>
                  </span>{" "}
                  <span>in total</span>
                </td>
              </tr>
            </tbody>
            <tbody>
              <tr>
                <th scope="row">Leverage</th>
                <td colSpan={2} className="pair gap" id="lev">
                  <span>{high}</span> <span>{low}</span>
                </td>
              </tr>
              <tr>
                <th scope="row">Open at once</th>
                <td colSpan={2}>{l.max_positions} positions, 12 orders</td>
              </tr>
              <tr>
                <th scope="row">First payout</th>
                <td colSpan={2}>
                  funded account up <span data-v="loss%">{percent(l.trail_bps)}</span>
                </td>
              </tr>
              <tr>
                <th scope="row">Time between payouts</th>
                <td colSpan={2} data-v="gap">
                  at least {claimGap(first.product)}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div className="held on-dark">
          <h3 className="t3">
            <span data-v="size">{label(first)}</span> challenge
          </h3>
          <p className="price">
            <b id="price">{whole(fee)}</b>
            <span id="unit">{asset}, one-time</span>
          </p>
          <fieldset className="pay">
            <legend>Pay with</legend>
            <div className="seg cols" style={{ "--n": code === "XLM" ? 1 : 2 } as CSSProperties}>
              <label>
                <input type="radio" name="pay" value="asset" defaultChecked />
                <span>{code}</span>
              </label>
              {code !== "XLM" && (
                <label>
                  <input type="radio" name="pay" value="XLM" />
                  <span>XLM</span>
                </label>
              )}
            </div>
          </fieldset>
          <div className="paynote" id="paynote">
            <p>One signature, if your wallet already holds {asset}.</p>
          </div>
          <div className="go-box">
            <a className="btn" id="go" href={`/checkout/${first.slug}`}>
              Start the {label(first)} challenge
            </a>
          </div>
          <div className="slot">
            <span className="hole" id="hole">
              <i id="slot" style={d(moonOf(first.cap, largest))} />
            </span>
            <div id="slotcap" aria-live="polite">
              <p className="cap-k">Reserved for you at purchase</p>
              <p className="cap-v">
                <b data-v="max">{whole(first.cap)}</b> <span className="unit">{asset}</span>
              </p>
            </div>
          </div>
          <div className="traveler" id="traveler" aria-hidden="true">
            <b>
              <canvas />
              <i />
            </b>
          </div>
        </div>
      </div>
    </section>
  );
}
