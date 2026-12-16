import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Checkout } from "@/components/app/Checkout";
import { Head, Section } from "@/components/app/ui";
import { assetName, claimGap, leverageGroups, onSale, percent } from "@/lib/catalog";
import { readBooks, readPlans } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { tokens } from "@/lib/format";

type Props = { params: Promise<{ plan: string }> };

async function planOf({ params }: Props) {
  const { plan: slug } = await params;
  const { network, deployment } = await liveConfig();
  const plan = (await readPlans(network, deployment)).find((p) => p.slug === slug.toLowerCase());
  return { network, deployment, plan };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { plan } = await planOf(props);
  return { title: plan ? `Start the ${plan.name} challenge` : "Plan not found" };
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
    ["First payout", `account up ${percent(limits.trail_bps)}`],
    ["Between payouts", `at least ${claimGap(plan.product)}`],
    ["Leverage", leverageGroups(plan.product).join("; ")],
  ];
  return (
    <>
      <Head title={`Start the ${plan.name} challenge.`} slim>
        {plan.demo && <p className="lead">Sprint is a demo: its prices are a public replay, one every 10 seconds.</p>}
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
              Amounts are in {asset}. These terms are stored in the contract, which no longer lets anyone change them once the plan is sold.{" "}
              <Link href="/rules">All rules</Link>
            </p>
          </aside>
        </div>
      </section>
    </>
  );
}
