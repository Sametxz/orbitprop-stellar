import type { Metadata } from "next";
import Link from "next/link";
import { Head, Section } from "@/components/app/ui";
import { assetName, claimGap, fillRange, leverageGroups, onSale, percent } from "@/lib/catalog";
import { readBooks, readPlans, readXlmPrices } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { duration, tokens } from "@/lib/format";
import { shared } from "@/lib/share";

export const metadata: Metadata = {
  title: "Plans",
  description: "Challenge sizes, fees and maximum rewards, read from the contract that sells them.",
  ...shared("plans", "OrdealProp. Pick a size. See the most you can earn."),
};

export default async function PlansPage() {
  const { network, deployment } = await liveConfig();
  const [plans, books] = await Promise.all([readPlans(network, deployment), readBooks(network, deployment)]);
  const xlm = await readXlmPrices(network, deployment, plans);
  const asset = assetName(deployment);
  const sizes = plans.filter((p) => !p.demo && p.active);
  const sprint = plans.find((p) => p.demo && p.active);
  const rules = sizes[0]?.product;
  const share = (start: bigint, bps: number) => tokens((start * BigInt(bps)) / 10_000n, 0);

  return (
    <>
      <Head title="Pick your size.">
        <p className="lead">
          One fee, two profit targets, and the most you can earn set aside in the contract when you buy. Trading is simulated and every amount is
          in {asset}, which has no value.
        </p>
        {sprint && onSale(sprint, books.vault) && (
          <div className="row cta">
            <Link className="link" href={`/checkout/${sprint.slug}`}>
              New here? Try a whole challenge in minutes
            </Link>
          </div>
        )}
      </Head>
      <Section tone="light">
        {sizes.length === 0 && <p className="lead">No plan is on sale right now.</p>}
        {sizes.length > 0 && (
          <table className="list plans">
            <caption className="sr">Plans on real market prices, amounts in {asset}</caption>
            <thead>
              <tr>
                <th scope="col">Account</th>
                <th scope="col">Fee</th>
                <th scope="col">Maximum reward</th>
                <th scope="col">Targets</th>
                <th scope="col">Daily loss limit</th>
                <th scope="col">Max loss</th>
                <th scope="col">
                  <span className="sr">Buy</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {sizes.map((p) => {
                const { limits, rules: r, fee } = p.product;
                const x = xlm.get(p.id);
                return (
                  <tr key={p.id}>
                    <th scope="row" className="size">
                      {p.name}
                    </th>
                    <td data-k="Fee">
                      <b>{tokens(fee)}</b>
                      {x !== undefined && <span>about {tokens(x, 0)} XLM</span>}
                    </td>
                    <td data-k="Maximum reward">
                      <b>{tokens(p.cap)}</b>
                    </td>
                    <td data-k="Targets">
                      {share(limits.start, r.p1_bps)}, then {share(limits.start, r.p2_bps)}
                    </td>
                    <td data-k="Daily loss limit">{share(limits.start, limits.daily_bps)}</td>
                    <td data-k="Max loss">{share(limits.start, limits.trail_bps)}</td>
                    <td className="buy">
                      {onSale(p, books.vault) ? (
                        <Link className="btn" href={`/checkout/${p.slug}`}>
                          Start {p.name}
                        </Link>
                      ) : (
                        <span className="soft">Sold out</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {sizes.length > 0 && xlm.size > 0 && (
          <p className="soft after">
            XLM amounts are what the fee costs now on the test network’s own exchange. Its rate is not the market’s.
          </p>
        )}
        {sprint && (
          <div className="aside-plan">
            <h2 className="t3">Sprint, a demo</h2>
            <p>
              The same path on a {tokens(sprint.product.limits.start)} simulated account and made-up prices, one every 10 seconds: phase 1 at{" "}
              +{percent(sprint.product.rules.p1_bps)}, phase 2 on a new account at +{percent(sprint.product.rules.p2_bps)}, then a funded one. It can take
              minutes, so you can see a challenge from purchase to payout. Fee {tokens(sprint.product.fee)}, maximum reward {tokens(sprint.cap)} {asset}: less than the fee, because
              anyone can know its prices in advance.
            </p>
            {onSale(sprint, books.vault) && (
              <Link className="btn ink" href={`/checkout/${sprint.slug}`}>
                Try Sprint
              </Link>
            )}
          </div>
        )}
      </Section>
      {rules && (
        <Section tone="night" title="The same on every size.">
          <dl className="facts">
            <div>
              <dt>Phase 1</dt>
              <dd>Reach +{percent(rules.rules.p1_bps)}.</dd>
            </div>
            <div>
              <dt>Phase 2</dt>
              <dd>Start again on a new account and reach +{percent(rules.rules.p2_bps)}.</dd>
            </div>
            <div>
              <dt>Daily loss limit</dt>
              <dd>{percent(rules.limits.daily_bps)} below the balance the day starts with, at 00:00 UTC.</dd>
            </div>
            <div>
              <dt>Max loss</dt>
              <dd>
                {percent(rules.limits.trail_bps)} below the start. The floor follows your highest balance up and stops at your starting balance.
              </dd>
            </div>
            <div>
              <dt>Your share</dt>
              <dd>
                {percent(rules.rules.split_bps)} of the funded account’s profit above its first {percent(rules.rules.buffer_bps)}, up to the maximum
                reward in total.
              </dd>
            </div>
            <div>
              <dt>Payouts</dt>
              <dd>
                From a funded account that is up {percent(rules.limits.trail_bps)}. The first one {claimGap(rules)} after funding at the earliest, the
                next ones at least as far apart.
              </dd>
            </div>
            <div>
              <dt>Orders</dt>
              <dd>
                You know the fill {fillRange(rules)} after you order: it is at a price that begins after your order, so nobody can have seen it. Each
                fill costs {rules.limits.fee_ppm / 10_000}% of its size, taken from the simulated balance.
              </dd>
            </div>
            <div>
              <dt>Markets</dt>
              <dd>{leverageGroups(rules).join("; ")}. Long and short, up to {rules.limits.max_positions} positions.</dd>
            </div>
            <div>
              <dt>Time limit</dt>
              <dd>
                None for a target, and no minimum number of days. An account on which nobody places or cancels an order for {duration(rules.limits.idle_secs)}{" "}
                ends.
              </dd>
            </div>
          </dl>
          <p className="after">
            <Link className="link" href="/rules">
              Read every rule with examples
            </Link>
          </p>
        </Section>
      )}
    </>
  );
}
