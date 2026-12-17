import type { Metadata } from "next";
import Link from "next/link";
import { Head } from "@/components/app/ui";
import { Doc, Part } from "@/components/app/Doc";
import { assetName, claimGap, fillRange, leverageGroups, percent } from "@/lib/catalog";
import { readPlans } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { duration, tokens } from "@/lib/format";

export const metadata: Metadata = {
  title: "Rules",
  description: "Every rule of a challenge with worked examples, read from the contract that enforces them.",
};

export default async function RulesPage() {
  const { network, deployment } = await liveConfig();
  const plans = (await readPlans(network, deployment)).filter((p) => p.active);
  const asset = assetName(deployment);
  // Worked examples use one size; the rules are the same on all but the demo.
  const example = plans.find((p) => p.name === "25K") ?? plans[0];
  if (!example) {
    return <Head title="The rules.">{<p className="lead">No plan is on sale right now, so there are no rules to show.</p>}</Head>;
  }
  const { limits: l, rules: r, markets } = example.product;
  const bps = (v: bigint, b: number) => (v * BigInt(b)) / 10_000n;
  const t = (v: bigint) => tokens(v, 0);
  const trail = bps(l.start, l.trail_bps);
  const up = l.start + bps(l.start, 400);
  const fee = (10_000n * 10_000_000n * BigInt(l.fee_ppm)) / 1_000_000n;
  const profit = bps(l.start, 600);
  const buffer = bps(l.start, r.buffer_bps);
  const reward = bps(profit - buffer, r.split_bps);

  return (
    <>
      <Head title="The rules.">
        <p className="lead">
          All of them. The contract enforces these and nothing else, so there is no clause that can take a pass or a reward back. Examples use the{" "}
          {example.name} plan.
        </p>
      </Head>
      <Doc tone="light">
        <Part title="Passing">
          <p>
            Phase 1 asks for a balance of <b>{t(l.start + bps(l.start, r.p1_bps))}</b>, {percent(r.p1_bps)} above the start. Phase 2 opens a new
            account of {t(l.start)} and asks for <b>{t(l.start + bps(l.start, r.p2_bps))}</b>, {percent(r.p2_bps)} above the start. Profit from phase 1
            does not carry over, and its losses do not either: both loss limits start again with the new account.
          </p>
          <p>
            The target counts your balance, not open profit. Close every position, cancel every order, then sign once to move on. The account you
            leave no longer counts for the challenge. There is no deadline for a target and no minimum number of days.
          </p>
        </Part>
        <Part title="Accounts nobody uses">
          <p>
            An account ends once you have placed or cancelled no order on it for <b>{duration(l.idle_secs)}</b>. Any order starts that time again, and
            your account’s page says when it is running out. What is open then closes at the price of that time, the challenge is over, and its
            reserve goes back to the vault.
          </p>
          <p>On a funded account whose payouts are open, the reward it had earned by then stays yours, and you can claim it later.</p>
        </Part>
        <Part title="Max loss">
          <p>
            The account ends when its equity falls below the max-loss floor. The floor starts {percent(l.trail_bps)} below the start, at{" "}
            <b>{t(l.start - trail)}</b>. When your balance makes a new high, the floor follows it up by the same amount. It never goes down, and it
            stops at <b>{t(l.start)}</b>.
          </p>
          <p>
            Example: you close trades and your balance reaches {t(up)}. The floor is now {t(up - trail)}. Open profit does not move it.
          </p>
        </Part>
        <Part title="Daily loss">
          <p>
            The account also ends when its equity falls more than {percent(l.daily_bps)} below the balance it had at 00:00 UTC. On the first day that
            is below <b>{t(l.start - bps(l.start, l.daily_bps))}</b>.
          </p>
          <p>
            Example: the day starts with a balance of {t(up)}. That day’s floor is {t(up - bps(up, l.daily_bps))}, and open losses count. A position
            held past midnight brings its open loss into the new day.
          </p>
        </Part>
        <Part title="Funded">
          <p>
            Passing phase 2 opens a third account, again at {t(l.start)} with the same loss limits. You get {percent(r.split_bps)} of its profit above the
            first {percent(r.buffer_bps)}, paid in {asset} from the reserve set aside when you bought, up to <b>{tokens(example.cap)}</b> in total.
          </p>
          <p>
            Payouts open once the max-loss floor has reached {t(l.start)}, which happens when the balance first reaches{" "}
            <b>{t(l.start + trail)}</b>. After that a claim needs three things: every position and order closed, {claimGap(example.product)} since you
            were funded or last claimed, and profit above the first {percent(r.buffer_bps)} that you have not claimed yet.
          </p>
          <p>
            Example: payouts are open and your balance is {t(l.start + profit)}. You can claim {percent(r.split_bps)} of {t(profit - buffer)}, which is{" "}
            {tokens(reward)}. If the funded account breaks a loss limit before you claim, the unclaimed part is gone.
          </p>
        </Part>
        <Part title="Orders and prices">
          <p>
            Prices come from Reflector, one every {duration(300)}. Each is the average of the trades in the {duration(300)} from its time on, and counts
            once it is final, {duration(example.product.finality_lag)} after that time. An order can only fill at a price timed after it, so no trade
            that was made before your order is in its price. You know your fill {duration(example.product.finality_lag)} after the next price begins:{" "}
            {fillRange(example.product)} after you order. A stop loss sent with the order already counts at the price it fills at.
          </p>
          <ul>
            <li>A market order fills at the next price.</li>
            <li>A limit order and a take profit fill at exactly their own price, once the market reaches it.</li>
            <li>
              If the price is already past a take profit when it starts to count, the position still closes at the take profit’s own price, which is
              worse than the market’s by then. A market or stop order can open past the take profit set for it: it then closes at once, at a loss.
            </li>
            <li>
              A stop order and a stop loss wait until a price reaches theirs, and fill at the price after that one. It can be worse than the one you set.
            </li>
            <li>A price timed before your cancel can still fill the order, even if it arrives after it.</li>
            <li>
              If a price is missing, orders in that market wait, and an open position counts at the last price there was. A market order is cancelled
              after {l.max_fill_delay_ticks} more prices without one. Once a market has had no price for a day, you can close a position there at the
              last one.
            </li>
          </ul>
        </Part>
        <Part title="Size and cost">
          <p>
            Leverage is {leverageGroups(example.product).join(" and ")}. You can hold {l.max_positions} positions at once, long or short, in{" "}
            {markets.length} markets. An order is cancelled if your free margin does not cover it when its turn comes. That margin is counted at the
            prices before the one it would fill at. If several limit orders wait, the earlier ones keep theirs first, whether their price is reached or not.
          </p>
          <p>
            Every fill costs {l.fee_ppm / 10_000}% of its size, taken from the simulated balance: {tokens(fee)} on a position of 10,000, once to open
            and once to close. There is no overnight cost.
          </p>
        </Part>
        <Part title="What is allowed">
          <p>
            Everything the contract accepts: news trading, holding overnight and over weekends, hedging, bots and AI agents. We cannot void a trade or
            a pass, because no function does that.
          </p>
        </Part>
        <Part title="Sprint">
          <p>
            Sprint is a demo on made-up prices, one every 10 seconds, with small targets so that a whole challenge takes minutes. Those prices are
            public in advance, so its maximum reward is below its fee.
          </p>
        </Part>
      </Doc>

      <section className="block on-dark">
        <div className="wrap">
          <h2>By plan, as stored in the contract.</h2>
          <div className="scroll">
            <table className="list">
              <thead>
                <tr>
                  <th scope="col">Plan</th>
                  <th scope="col" className="num">
                    Fee
                  </th>
                  <th scope="col" className="num">
                    Phase 1
                  </th>
                  <th scope="col" className="num">
                    Phase 2
                  </th>
                  <th scope="col" className="num">
                    Daily loss
                  </th>
                  <th scope="col" className="num">
                    Max loss
                  </th>
                  <th scope="col" className="num">
                    Maximum reward
                  </th>
                  <th scope="col" className="num">
                    Between payouts
                  </th>
                  <th scope="col" className="num">
                    Ends unused after
                  </th>
                </tr>
              </thead>
              <tbody>
                {plans.map((p) => {
                  const { limits, rules, fee: price } = p.product;
                  return (
                    <tr key={p.id}>
                      <th scope="row">
                        <b>{p.name}</b>
                      </th>
                      <td className="num">{tokens(price)}</td>
                      <td className="num">+{percent(rules.p1_bps)}</td>
                      <td className="num">+{percent(rules.p2_bps)}</td>
                      <td className="num">{percent(limits.daily_bps)}</td>
                      <td className="num">{percent(limits.trail_bps)}</td>
                      <td className="num">{tokens(p.cap)}</td>
                      <td className="num">{claimGap(p.product)}</td>
                      <td className="num">{duration(limits.idle_secs)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="row after">
            <Link className="btn" href="/plans">
              See the plans
            </Link>
            <Link className="link" href="/how-it-works">
              How the contracts enforce this
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
