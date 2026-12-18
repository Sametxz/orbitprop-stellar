import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Checkout } from "@/components/app/Checkout";
import { Head } from "@/components/app/ui";
import { assetName, claimGap, fillRange, leverageGroups, onSale, percent } from "@/lib/catalog";
import { readBooks, readPlans } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { duration, tokens } from "@/lib/format";

type Props = { params: Promise<{ plan: string }> };

async function planOf({ params }: Props) {
  const { plan: slug } = await params;
  const { network, deployment } = await liveConfig();
  const plan = (await readPlans(network, deployment)).find((p) => p.slug === slug.toLowerCase());
  return { network, deployment, plan };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { deployment, plan } = await planOf(props);
  if (!plan) return { title: "Plan not found" };
  return {
    title: `Start the ${plan.name} challenge`,
    description: `One fee of ${tokens(plan.product.fee)} ${assetName(deployment)}, and ${tokens(plan.cap)}, the most you can earn, set aside when you buy. ${
      plan.demo ? "A demo on made-up prices that takes minutes." : "Simulated trading at real market prices."
    }`,
  };
}

export default async function CheckoutPage(props: Props) {
  const { network, deployment, plan } = await planOf(props);
  if (!plan) notFound();
  const { vault } = await readBooks(network, deployment);
  const { limits, rules, fee } = plan.product;
  const asset = assetName(deployment);
  const share = (bps: number) => tokens((limits.start * BigInt(bps)) / 10_000n);
  const terms: [string, string, string?][] = [
    ["Simulated account", tokens(limits.start)],
    ["Phase 1 target", `+${share(rules.p1_bps)}`, percent(rules.p1_bps)],
    ["Phase 2 target, on a new account", `+${share(rules.p2_bps)}`, percent(rules.p2_bps)],
    ["Daily loss limit, first day", share(limits.daily_bps), percent(limits.daily_bps)],
    ["Max loss, at the start", share(limits.trail_bps), percent(limits.trail_bps)],
    ["Your share of profit", percent(rules.split_bps)],
    ["Maximum reward, in total", tokens(plan.cap)],
    ["First payout", `once the funded account is up ${percent(limits.trail_bps)}, ${claimGap(plan.product)} after funding at the earliest`],
    ["Between payouts", `at least ${claimGap(plan.product)}`],
    ["Leverage", leverageGroups(plan.product).join("; ")],
    ["An order fills", plan.demo ? "within about 20 seconds" : `${fillRange(plan.product)} after you send it`],
    ["Cost of each fill", `${limits.fee_ppm / 10_000}% of its size, from the simulated balance`],
    ["Ends if unused for", duration(limits.idle_secs)],
  ];
  return (
    <>
      <Head title={`Start the ${plan.name} challenge.`} slim>
        {plan.demo && <p className="lead">Sprint is a demo. Its prices are made up and public in advance, one every 10 seconds.</p>}
      </Head>
      <section className="block on-light checkout">
        <div className="wrap grid">
          <div className="pay-side">
            <Checkout
              plan={{ id: plan.id, name: plan.name, fee, cap: plan.cap }}
              available={onSale(plan, vault)}
            />
          </div>
          <aside className="terms-side">
            <h2 className="t3">What you get</h2>
            <table className="list compact">
              <caption className="sr">
                Terms of the {plan.name} challenge, amounts in {asset}
              </caption>
              <tbody>
                {terms.map(([name, value, pct]) => (
                  <tr key={name}>
                    <th scope="row">{name}</th>
                    <td>{pct ? `${pct}, ${value}` : value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="small soft">
              Amounts are in {asset}. These terms are stored in the contract, and nobody can change them: a plan can only be taken off sale.{" "}
              <Link href="/rules">All rules</Link>
            </p>
          </aside>
        </div>
      </section>
    </>
  );
}
