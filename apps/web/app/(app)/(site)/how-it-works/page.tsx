import type { Metadata } from "next";
import Link from "next/link";
import { Doc, Part } from "@/components/app/Doc";
import { Head } from "@/components/app/ui";
import { assetName, percent } from "@/lib/catalog";
import { readPlans } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { explorer } from "@/lib/explorer";
import { shared } from "@/lib/share";

export const metadata: Metadata = {
  title: "How it works",
  description: "What happens on chain from buying a challenge to claiming a reward, and what you have to trust.",
  ...shared("how-it-works", "OrdealProp. How it works, and what you still trust."),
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
            cover the reward, the purchase fails and no fee is taken.
          </p>
          <p>
            Loss limits, markets and leverage are copied into your account, and the venue has no function to change them, for anybody. Targets,
            profit share and maximum reward stay in the plan, which nobody can change either.
          </p>
        </Part>
        <Part title="You trade">
          <p>
            An order is a signed transaction that stores what you want and when you asked for it. It can only fill at a price timed after it. That is
            what makes a public ledger safe to trade on: everyone can see your order, but its fill depends on a price that is not out yet, and you
            cannot use one you have already seen.
          </p>
        </Part>
        <Part title="Prices decide">
          <p>
            Every five minutes Reflector, a public oracle on Stellar, publishes prices. A {to(c.reflector_adapter?.id, "price adapter")} keeps each
            one for good, under the time its five minutes began. The venue walks your account through every price in order: fills, stop losses, take profits, then the loss limits.
          </p>
          <p>
            Anyone can send that step. Our keeper does it all day, and an open account page can do it if the keeper is late. Who sends it, and when, cannot change
            the result, because the account’s state depends only on your orders and the prices.
          </p>
        </Part>
        <Part title="You pass">
          <p>
            When the balance is at the target you sign to move on. The program reads your account from the venue, checks the target itself and opens
            your next account in the same transaction, back at the starting balance.{" "}
            {plan &&
              `Phase 1 asks for +${percent(plan.product.rules.p1_bps)}, phase 2 for +${percent(plan.product.rules.p2_bps)}, and then you are funded.`}{" "}
            Nobody reviews or approves it.
          </p>
        </Part>
        <Part title="You get paid">
          <p>
            You sign a claim. The program works out your share and sends {asset} from your reserve to your wallet in that same transaction. Nobody
            reviews it first.
          </p>
        </Part>
      </Doc>
      <Doc tone="night">
        <Part title="What you still trust">
          <ul>
            <li>
              <b>Reflector’s prices.</b> We cannot change them, and the contracts use no second source. Our keeper and the{" "}
              <Link href="/verify">verify page</Link> hold them next to Chainlink’s, except SOL’s, which Chainlink does not have on testnet; a wrong price
              would show there, but it would still count.
            </li>
            <li>
              <b>The payment token.</b> Rewards are paid in Circle’s test USDC. Circle could freeze any address that holds it, the vault too, and
              payouts would then wait.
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
            The challenge program has an admin key. It can add a plan, stop selling one, and withdraw vault funds that are not set aside for traders,
            fees included. It cannot change a plan, take from a reserve, or touch a trading account. The venue and the price adapter have no admin.
          </p>
        </Part>
        <Part title="If something stops">
          <ul>
            <li>Our keeper stops: anyone can write prices to accounts, and an open account page does it with a guest or one-click key, or offers a button. A price
              that nobody stores within about a day is skipped, the same for every account.</li>
            <li>
              Reflector stops: positions count at the last price, orders wait, and all goes on when it returns. If it does not, you can close what is open
              at the last price, from a day after it on.
            </li>
            <li>
              You stop: an account on which you place or cancel no order for a month or so ends, so that no reserve is held for ever. The{" "}
              <Link href="/rules">rules</Link> say after how long.
            </li>
            <li>This website stops: your account and reserve stay in the contracts, and any Stellar client can call them.</li>
          </ul>
        </Part>
        <Part title="For AI agents">
          <p>
            An agent can trade an account through our MCP server with its own key. You give that key access on your account’s page, until a date
            you set. It can place and cancel orders, so it can also lose the challenge. It cannot claim, move funds or extend its own access. It can
            check any account with <code>verify_account</code>.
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
