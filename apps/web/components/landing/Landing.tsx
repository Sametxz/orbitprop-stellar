import { Fragment, type CSSProperties, type ReactNode } from "react";
import { percent, type Plan } from "@/lib/catalog";
import { questions } from "@/lib/faq";
import { SiteFooter, type FooterContract } from "@/components/SiteFooter";
import { SiteNav } from "@/components/SiteNav";
import { DAYS, EXAMPLE, HEIGHT, PHASE1, PHASE2, POINTS_PER_DAY, TOP, WIDTH, dailyLimits, dayFloors, equityLine, fromTop, moonPhase, trailingFloor } from "./chart";
import { LandingScript } from "./LandingScript";
import { Proofs, type Attempt } from "./Proofs";
import { Sizes } from "./Sizes";
import { label, scriptPlan, whole } from "./view";

export interface LandingProps {
  /** Every plan the program lists; what is off sale is left out here. */
  plans: Plan[];
  /** XLM the fee of each plan costs now, by product id. */
  xlm: Map<number, bigint>;
  /** Code of the asset fees are paid in. */
  code: string;
  network: string;
  links: { venue?: string; prices?: string };
  contracts: FooterContract[];
  proofs?: { day: string; attempts: Attempt[] };
}

export function Landing(props: LandingProps) {
  const { code, proofs } = props;
  const sizes = props.plans.filter((p) => !p.demo && p.active);
  const sprint = props.plans.find((p) => p.demo && p.active);
  const all = sprint ? [...sizes, sprint] : sizes;
  const first = sizes[1] ?? all[0];
  const largest = all.reduce((m, p) => (p.cap > m ? p.cap : m), 1n);
  const data = Object.fromEntries(all.map((p) => [label(p), scriptPlan(p, largest, props.xlm.get(p.id))]));
  const faq = questions({ ...props.links, code }).filter((q) => q.top);

  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <SiteNav />
      <main id="main" tabIndex={-1}>
        <section id="hero" className="on-dark">
          <div className="still" aria-hidden="true">
            <img className="w" alt="" src="/landing/planet-wide.webp" fetchPriority="high" />
            <img className="s" alt="" src="/landing/planet-stacked.webp" />
          </div>
          <canvas id="sky" aria-hidden="true" />
          <div className="hs" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </div>
          <div className="hm" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </div>
          <div className="wrap hero-copy">
            <h1>
              <span>A prop firm</span> <span>that can’t change</span> <span>its mind.</span>
            </h1>
            <p className="sub">
              Crypto trading challenges whose rules nobody can change, with your maximum reward set aside when you buy. Simulated trading on
              Stellar testnet; test assets have no value.
            </p>
            {first && (
              <>
                <div className="pick">
                  {sizes.length > 1 && (
                    <fieldset>
                      <legend>Account size</legend>
                      <div className="seg cols" style={{ "--n": sizes.length } as CSSProperties}>
                        {sizes.map((p) => (
                          <label key={p.id}>
                            <input type="radio" name="hero-size" value={label(p)} defaultChecked={p === first} />
                            <span>{label(p)}</span>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  )}
                  <dl className="vals">
                    <div>
                      <dt>One-time fee</dt>
                      <dd>
                        <b data-v="fee">{whole(first.product.fee)}</b> <span className="unit">test {code}</span>
                      </dd>
                    </div>
                    <div>
                      <dt>Your maximum reward</dt>
                      <dd>
                        <b data-v="max">{whole(first.cap)}</b> <span className="unit">test {code}</span>
                      </dd>
                    </div>
                  </dl>
                </div>
                <div className="cta">
                  <a className="btn" href="#sizes">
                    See the&nbsp;<span data-v="size">{label(first)}</span>&nbsp;challenge
                  </a>
                  {sprint ? (
                    <a className="link" href={`/checkout/${sprint.slug}`}>
                      Try a whole challenge in minutes
                    </a>
                  ) : (
                    <a className="link" href="/transparency">
                      See every fee and reward
                    </a>
                  )}
                </div>
              </>
            )}
          </div>
        </section>

        <Sealed />
        <Rules sizes={sizes} first={first} />
        {first ? (
          <Sizes sizes={sizes} sprint={sprint} first={first} largest={largest} code={code} />
        ) : (
          <section id="sizes" className="on-light">
            <div className="wrap" style={{ paddingBlock: "var(--space, 96px)" }}>
              <h2>The plans could not be read from the chain.</h2>
              <p className="lead" style={{ marginTop: 20 }}>
                They are shown only as the contract has them. Please reload the page in a minute.
              </p>
            </div>
          </section>
        )}
        {proofs && <Proofs {...proofs} />}
        <Compare />
        <Agents refused={!!proofs} />

        <section id="faq" className="on-light">
          <div className="wrap grid">
            <h2>Before you sign.</h2>
            <div className="qs">
              {faq.map((x) => (
                <details key={x.q} open>
                  <summary className="t3">
                    {x.q}
                    <i aria-hidden="true" />
                  </summary>
                  <p>{x.a}</p>
                </details>
              ))}
              <p className="more">
                <a className="link" href="/faq">
                  All questions
                </a>
              </p>
            </div>
          </div>
        </section>

        <section id="start" className="on-dark">
          <canvas id="crescent" aria-hidden="true" />
          <i className="pass" aria-hidden="true">
            <canvas />
          </i>
          <div className="wrap">
            <div className="copy">
              <h2>
                <span>Read the contract</span> <span>before you pay</span> <span>for a challenge.</span>
              </h2>
              <div className="cta">
                <a className="btn" href="#sizes">
                  Choose a size
                </a>
                <a className="link" href={props.links.venue ?? "/verify"}>
                  {props.links.venue ? "Read the venue contract" : "Check the contracts"}
                </a>
              </div>
            </div>
          </div>
        </section>
      </main>
      <SiteFooter network={props.network} contracts={props.contracts} />
      {first && <LandingScript plans={data} code={code} />}
    </>
  );
}

function Sealed() {
  const bands = [
    ["Your rules", "Targets, loss limits and leverage are part of the plan you buy, and the contract has no way to edit a plan. Nobody can, including us."],
    [
      "Your prices",
      "Reflector, a public oracle, publishes a price every five minutes: the average of the trades in them. Your order fills at the first one that begins after it, so nobody can know it in advance. Sprint, the demo, runs on made-up prices that are public in advance, so its maximum reward is below its fee.",
    ],
    ["Your verdict", "The contract computes passed or failed from your orders and the price series. Anyone can work it out again and compare, for as long as public nodes keep an account’s events: about a week."],
    ["Your reward", "The most you can earn moves into a reserve in the same transaction that sells you the challenge. The admin cannot withdraw it. Your claim pays it out, or it returns to the vault if the challenge ends."],
  ];
  return (
    <section id="sealed" className="on-dark">
      <canvas id="dusk" aria-hidden="true" />
      <i className="pass" aria-hidden="true" />
      {bands.map(([title, text], i) => (
        <div className="band" key={title}>
          {i === 0 && (
            <div className="wrap">
              <h2>Four things we can’t touch after you buy.</h2>
            </div>
          )}
          <div className="wrap grid">
            <h3>{title}</h3>
            <p>{text}</p>
          </div>
        </div>
      ))}
    </section>
  );
}

/** Axis labels of the example chart, in % of the start. */
const AXIS = [100 + EXAMPLE.p2, 100 + EXAMPLE.p1, 100, 100 - EXAMPLE.trail];
const RUNS = [PHASE1, PHASE2];
const VIEW = `0 0 ${WIDTH} ${HEIGHT}`;
/** Where phase 2's account opens, in points from the left. */
const TURN = PHASE2.day * POINTS_PER_DAY;
/** The example's last day. */
const END = PHASE2.equity.at(-1)!;
/** Moves a dot drawn at the plot's top left corner to a point of the plot. */
const point = (x: number, equity: number) => ({ transform: `translate(${((100 * x) / WIDTH).toFixed(3)}%,${fromTop(equity)}%)` });

function Rules({ sizes, first }: { sizes: Plan[]; first?: Plan }) {
  const r = first?.product.rules;
  const l = first?.product.limits;
  return (
    <section id="rules" className="on-dark">
      <div className="wrap">
        <div className="grid rules-head">
          <h2>Reach two targets. Stay above two floors.</h2>
          <p>
            Phase 1, phase 2 and the funded stage each start on a fresh account. Fall below either floor and the challenge ends. Here is an example that
            passes both phases.
          </p>
        </div>
        <div className="axis-row">
          <span className="small soft">Example account</span>
          <fieldset>
            <legend className="sr">Show the axis in</legend>
            <div className="seg">
              <label>
                <input type="radio" name="axis" value="%" defaultChecked />
                <span>%</span>
              </label>
              {sizes.map((p) => (
                <label key={p.id}>
                  <input type="radio" name="axis" value={label(p)} />
                  <span>{label(p)}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>
        <figure
          className="chart"
          id="chart"
          aria-label="Example over 12 days. The phase 1 account starts at 100% and reaches its target of 105% on day 4. Phase 2 opens a new account at 100%, which reaches its target of 108% on day 12. Both stay above both loss floors throughout: a daily limit 5% below the balance each day starts with, and a max-loss floor that starts at 90% on each account, follows the highest balance up and stops at 100%."
        >
          <div className="y" id="yaxis">
            {AXIS.map((y) => (
              <span key={y} data-y={y} style={{ top: `${fromTop(y)}%` }}>
                {y}%
              </span>
            ))}
          </div>
          <div className="plot">
            <div className="clip">
              <svg viewBox={VIEW} preserveAspectRatio="none" aria-hidden="true">
                {RUNS.map((run) => (
                  <Fragment key={run.day}>
                    <path d={`${trailingFloor(run)}V${HEIGHT}H${run.day * POINTS_PER_DAY}Z`} fill="#7A3222" />
                    <path d={trailingFloor(run)} fill="none" stroke="#E08A63" strokeWidth="2" />
                    <path d={dailyLimits(run)} fill="none" stroke="#E3CFAF" strokeWidth="2" />
                  </Fragment>
                ))}
              </svg>
            </div>
            <svg viewBox={VIEW} preserveAspectRatio="none" aria-hidden="true">
              {RUNS.map((run) => (
                <polyline
                  key={run.day}
                  className="equity"
                  points={equityLine(run)}
                  fill="none"
                  stroke="#F6F1EA"
                  strokeWidth="3"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              ))}
            </svg>
            <div className="cover" id="cover" />
            <div className="clip" aria-hidden="true">
              <div className="ahead" id="ahead" data-floors={dayFloors.join(" ")}>
                <i />
              </div>
            </div>
            <svg viewBox={VIEW} preserveAspectRatio="none" aria-hidden="true">
              <path
                d={`M0 ${TOP - 100 - EXAMPLE.p1}H${TURN}M${TURN} ${TOP - 100 - EXAMPLE.p2}H${WIDTH}M${TURN} 0V${HEIGHT}`}
                fill="none"
                stroke="#F6F1EA"
                strokeOpacity=".3"
              />
            </svg>
            <div className="ring6" id="ok1" style={point(TURN, PHASE1.equity.at(-1)!)} />
            <div className="dot" id="dot" style={point(WIDTH, END)} />
            <span className="mark m-ok1" id="ok1t">
              Passed, day 4
            </span>
            <span className="mark m-ok2" id="ok2t">
              Passed, day 12
            </span>
            <span className="mark m-acc1">Phase 1</span>
            <span className="mark m-acc2">
              Phase 2<span className="long">, new account</span>
            </span>
            <span className="mark m-p1">Target +{EXAMPLE.p1}%</span>
            <span className="mark m-p2">Target +{EXAMPLE.p2}%</span>
            <span className="mark m-start">Start</span>
            <span className="mark m-daily">
              <span>Daily limit: 5%</span>{" "}
              <span className="under">
                below <span className="long">the </span>day’s start<span className="long">ing balance</span>
              </span>
            </span>
            <span className="mark m-max">
              Max loss: 10%<span className="long">. It follows your balance up and stops at the start.</span>
            </span>
          </div>
          <div className="days" aria-hidden="true">
            {Array.from({ length: DAYS }, (_, i) => (
              <span key={i}>
                {i === 0 ? (
                  <>
                    <span className="dw">Day </span>1
                  </>
                ) : (
                  i + 1
                )}
              </span>
            ))}
          </div>
          <p className="daily-note">
            The daily limit counts from the balance each day starts with. The max-loss floor starts 10% down, follows your highest balance up and
            stops at your starting balance.
          </p>
        </figure>
        {r && l && (
          <div className="phases">
            <p>
              <b>Phase 1.</b> Make {percent(r.p1_bps)} on your first account.
            </p>
            <p>
              <b>Phase 2.</b> Start again on a new account of the same size and make {percent(r.p2_bps)}.
            </p>
            <p>
              <b>Funded.</b> Trade a third, also fresh and simulated. <code>claim()</code> pays you {percent(r.split_bps)} of its simulated profit above the
              first {percent(r.buffer_bps)}, until your payouts add up to the maximum reserved for you. The first payout opens once the closed balance
              has reached +{percent(l.trail_bps)}.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

function Compare() {
  const rows: [question: string, theirs: string, why: string, ours: string, because: ReactNode][] = [
    ["Can the rules change after I pay?", "They can.", "Rules live on the firm’s server.", "No.", "Nobody can change a plan, only take it off sale."],
    ["Who decides if I passed?", "The firm.", "Usually on its own system.", "The contract.", "From your orders and public prices."],
    ["Is my reward set aside?", "Rarely published.", "A few show a reserve wallet.", "Yes.", "The full maximum, at purchase."],
    [
      "Can the firm refuse a payout?",
      "Often.",
      "Terms often leave payouts to the firm’s discretion.",
      "No.",
      <Fragment key="claim">
        The contract decides, and your own <code>claim()</code> pays it.
      </Fragment>,
    ],
    ["Can I check all this?", "Partly.", "Usually payouts, not the evaluation.", "Yes.", "Orders, prices and results are on chain; the full check reaches back about a week."],
    ["Is it real money today?", "In part.", "Fees and payouts are real; trading is often simulated.", "No.", "Testnet only. Test assets have no value."],
  ];
  return (
    <section id="compare" className="on-light">
      <div className="wrap">
        <h2>Ask any prop firm these six questions.</h2>
        <table className="ask" role="table">
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader">
                Question
              </th>
              <th scope="col" role="columnheader">
                Typical prop firm
              </th>
              <th scope="col" role="columnheader">
                OrbitProp
              </th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {rows.map(([question, theirs, why, ours, because]) => (
              <tr role="row" key={question}>
                <th scope="row" role="rowheader" className="t3">
                  {question}
                </th>
                <td role="cell" data-who="Typical prop firm">
                  <b>{theirs}</b>
                  <span>{why}</span>
                </td>
                <td role="cell" data-who="OrbitProp">
                  <b>{ours}</b>
                  <span>{because}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="small soft">
          The middle column is our summary of common practice; firms differ. Reported cases:{" "}
          <a href="https://financemagnates.com/forex/prop-firm-fundingticks-faces-massive-backlash-after-retroactive-rule-change/">
            rules changed after the sale
          </a>{" "}
          (2025) and{" "}
          <a href="https://www.financemagnates.com/forex/prop-trading-firm-the-funded-trader-cites-internal-audit-to-suspend-payouts/">
            payouts suspended
          </a>{" "}
          (2024).
        </p>
      </div>
    </section>
  );
}

function Agents({ refused }: { refused: boolean }) {
  const can: [string, string[]][] = [
    ["place market, limit and stop orders", ["place_order"]],
    ["set stop-loss and take-profit", ["set_brackets"]],
    ["close and cancel", ["close_position", "cancel_order"]],
    ["read the account and prices, and verify the account", ["get_account", "get_prices", "verify_account"]],
  ];
  return (
    <section id="agents" className="on-dark">
      <div className="wrap grid">
        <div className="agent-head">
          <h2>Let an agent trade your account for up to 30 days.</h2>
          <p>
            Give an agent’s key access on your account’s page, and it can trade that one account until the day you choose. It works through the
            OrbitProp MCP server, which can also cap its order size. An agent can lose the challenge, as you can.
          </p>
        </div>
        <div className="phase">
          <div className="phase-moon" id="phasemoon" aria-hidden="true">
            <svg viewBox="-300 -300 600 600">
              <circle r="299" fill="#0B1517" />
              <path id="lit" transform="rotate(-18)" d={moonPhase(14)} fill="#CFC8BC" />
            </svg>
            <canvas />
          </div>
          <div className="range">
            <label htmlFor="access">Access ends after</label>
            <output id="days" className="pnum" htmlFor="access">
              14 days
            </output>
            <input type="range" id="access" min="1" max="30" defaultValue="14" aria-valuetext="14 days" />
            <p className="small soft">The lit part is the share of the 30 days the contract allows.</p>
          </div>
        </div>
        <div className="lists">
          <div>
            <h3 className="t3">It can</h3>
            <ul>
              {can.map(([what, tools]) => (
                <li key={what}>
                  {what}{" "}
                  <span className="tools">
                    {tools.map((t) => (
                      <code key={t}>{t}</code>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="t3">It cannot</h3>
            <ul>
              <li>
                claim your reward, because <code>claim</code> needs your signature
              </li>
              <li>extend its own access{refused && <>, <a href="#proof-agent">refused on chain</a></>}</li>
              <li>trade any account you did not give it</li>
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
