import type { Metadata } from "next";
import Link from "next/link";
import { Doc, Part } from "@/components/app/Doc";
import { Head } from "@/components/app/ui";

export const metadata: Metadata = { title: "Risk notice", description: "What can go wrong with a challenge, and what it does not tell you about real trading." };

export default function RiskPage() {
  return (
    <>
      <Head title="Risk notice." slim />
      <Doc tone="light">
        <Part title="Most challenges fail">
          <p>
            Passing needs profit without a deep loss on the way, and most people who try that do not manage it. Expect to lose the fee. The share of
            challenges that got funded here is on the <Link href="/transparency">transparency page</Link>.
          </p>
        </Part>
        <Part title="Results are simulated">
          <p>
            Orders fill against a published price with no spread, no market depth and no effect on the market. A real market would fill you worse. A
            result here says little about trading with real money, and past results do not predict later ones.
          </p>
        </Part>
        <Part title="Prices come in steps">
          <p>
            A price comes every five minutes, or every 10 seconds on Sprint. Between two of them the market can move past your stop loss. The position
            then closes at the price after the one that reached it, not at yours, so you can lose more than you planned. Either step can also take the
            account below a loss limit, which ends the challenge.
          </p>
          <p>
            On the 10K to 100K plans you also learn a price only some minutes later, and so whether and where an order filled. Until then you can cancel
            nothing that has already filled and close no position you do not know of, so set a stop loss together with the order.
          </p>
        </Part>
        <Part title="Leverage">
          <p>
            Leverage multiplies losses as much as gains. At 1:5, a 1% move against a position that uses all your margin costs 5% of the account, which is
            the whole daily limit on the 10K to 100K plans.
          </p>
        </Part>
        <Part title="The law">
          <p>
            This is a demo with test money, open to look at from anywhere. Regulators in{" "}
            <a href="https://www.fsma.be/en/warnings/fsma-warns-consumers-against-shadow-investment-game">Belgium</a> and{" "}
            <a href="https://www.consob.it/web/consob-and-its-activities/w/press-release-of-28-july-2024">Italy</a> have warned about paid trading
            challenges, and countries treat them differently. A version with real money would first need legal advice in each country it serves, and age
            and country checks. There is none today.
          </p>
        </Part>
        <Part title="The technology">
          <ul>
            <li>The contracts have not been audited by an outside firm, and a bug could lose a reserve or an account.</li>
            <li>The price oracle can publish a wrong price, and the contracts would use it. It can also stop: then your challenge cannot go on, and no fee is returned.</li>
            <li>The network or our servers can be slow or down, and a transaction can fail after you sign it.</li>
            <li>The test network can be reset.</li>
          </ul>
        </Part>
      </Doc>
    </>
  );
}
