import type { Metadata } from "next";
import Link from "next/link";
import { Doc, Part } from "@/components/app/Doc";
import { Head } from "@/components/app/ui";
import { assetName, percent } from "@/lib/catalog";
import { readPlans } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { explorer } from "@/lib/explorer";

export const metadata: Metadata = {
  title: "How it works",
  description: "What happens on chain from buying a challenge to claiming a reward, and what you have to trust.",
};

export default async function HowItWorksPage() {
  const { network, deployment } = await liveConfig();
  const plan = (await readPlans(network, deployment)).find((p) => !p.demo && p.active);
  const asset = assetName(deployment);
  const c = deployment.contracts;
  const to = (id: string | undefined, text: string) => {
    const href = id && explorer(network, "contract", id);
    return href ? <a href={href}>{text}</a> : text;
  };
  return (
    <>
      <Head title="How it works.">
        <p className="lead">
          A prop firm usually runs on its own server: its prices, its rules, its word. Here each of those is a public contract on Stellar, and this
          site is only a way to use them.
        </p>
      </Head>
      <Doc tone="light">
        <Part title="You buy a challenge">
          <p>
            You sign one call to the {to(c.prop_challenge.id, "challenge program")}. In the same transaction it takes the fee in {asset}, sets your
            maximum reward aside in its vault and opens a simulated account for you in the {to(c.venue.id, "trading venue")}. If the vault cannot
            cover the reward, the purchase fails and you keep your money.
          </p>
          <p>The plan’s rules are copied into your account. The venue has no function to change them, for anybody.</p>
        </Part>
        <Part title="You trade">
          <p>
            An order is a signed transaction that stores what you want and when you asked for it. It can only fill at a price published later. That is
            what makes a public ledger safe to trade on: nobody, including us, can see your order and trade ahead of it in your account, and you
            cannot use a price you have already seen.
          </p>
        </Part>
        <Part title="Prices decide">
          <p>
            Every five minutes Reflector, a public oracle on Stellar, publishes prices. A {to(c.reflector_adapter?.id, "price adapter")} keeps each
            one for good. The venue walks your account through every price in order: fills, stop losses, take profits, then the loss limits.
          </p>
          <p>
            Anyone can send that step. Our keeper does it all day; your browser does it if the keeper is late. Who sends it, and when, cannot change
            the result, because the account’s state depends only on your orders and the prices.
          </p>
        </Part>
        <Part title="You pass">
          <p>
            When the balance is at the target you sign to move on. The program reads your account from the venue and checks the target itself.{" "}
            {plan && `After phase 2, at +${percent(plan.product.rules.p2_bps)}, it opens your funded account.`} Nobody reviews or approves it.
          </p>
        </Part>
        <Part title="You get paid">
          <p>
            You sign a claim. The program works out your share and sends {asset} from your reserve to your wallet in that same transaction. No request,
            no waiting for a payout run.
          </p>
        </Part>
      </Doc>
      <Doc tone="night">
        <Part title="What you still trust">
          <ul>
            <li>
              <b>Reflector’s prices.</b> We cannot change them, and nothing checks them against a second source.
            </li>
            <li>
              <b>The code.</b> It is tested but has not been audited by an outside firm. Its hashes are on the <Link href="/verify">verify page</Link>.
            </li>
            <li>
              <b>This website,</b> for what it shows and asks you to sign. The contracts accept the same calls from any other client.
            </li>
            <li>
              <b>Stellar testnet.</b> It is a test network and can be reset.
            </li>
          </ul>
        </Part>
        <Part title="What the admin can do">
          <p>
            The challenge program has an admin key. It can add a plan, stop selling one, and withdraw vault funds that are not set aside for traders.
            It cannot change a plan that has been sold, take from a reserve, or touch a trading account. The venue and the price adapter have no admin.
          </p>
        </Part>
        <Part title="If something stops">
          <ul>
            <li>Our keeper stops: anyone can write prices to accounts, and this site does it for you while you have it open.</li>
            <li>
              Reflector stops: accounts freeze at the last price and continue when it returns. A price nobody stored within about a day is a gap, the
              same for every account.
            </li>
            <li>This website stops: your account and reserve stay in the contracts, and any Stellar client can call them.</li>
          </ul>
        </Part>
        <Part title="For AI agents">
          <p>
            An agent can trade an account through our MCP server with its own key. That key can place and cancel orders until a date you set, and
            nothing else: it cannot claim, move funds or extend its own access. It can also replay any account and check the verdict with{" "}
            <code>verify_account</code>.
          </p>
        </Part>
        <div className="row after">
          <Link className="btn" href="/checkout/sprint">
            Try it in minutes with Sprint
          </Link>
          <Link className="link" href="/rules">
            Read the rules
          </Link>
        </div>
      </Doc>
    </>
  );
}
