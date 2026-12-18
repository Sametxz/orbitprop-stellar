import type { Metadata } from "next";
import { Doc, Part } from "@/components/app/Doc";
import { Head } from "@/components/app/ui";
import { appConfig } from "@/lib/config";

export const metadata: Metadata = { title: "Privacy", description: "What this site stores, what is public on the ledger, and who your browser talks to." };

const host = (url: string | undefined) => url && new URL(url).host;

export default function PrivacyPage() {
  const { network } = appConfig();
  const spare = network.rpcFallbackUrls?.map((url) => host(url)).join(", ");
  return (
    <>
      <Head title="Privacy." slim>
        <p className="soft">Last changed 17 December 2026</p>
      </Head>
      <Doc tone="light">
        <Part title="What we keep">
          <p>Nothing about you. There are no accounts, no email addresses, no cookies and no analytics, and we run no database.</p>
        </Part>
        <Part title="What is public">
          <p>
            Your wallet address, your challenges, every order and every payout are on the Stellar ledger. Anyone can read them, nobody can delete them,
            and this site shows them on pages anyone can open. Use a fresh address if you do not want them tied to one you already use.
          </p>
        </Part>
        <Part title="What your browser stores">
          <ul>
            <li>Which wallet you connected and its address, so that the next visit can reconnect it.</li>
            <li>If you use a guest key: the secret key itself.</li>
            <li>If you turn on one-click trading: a key that can place and cancel orders on one account for about a day.</li>
            <li>What is still on its way: a purchase you signed, and the exits you chose for an order that has not filled.</li>
            <li>How you set up the trading page: the look of the chart and your lines on it, for example, and whether to tell you of fills.</li>
            <li>If you chose to write missing prices while our keeper was late: the key with free test XLM that your browser made for that. It has nothing to do with yours.</li>
          </ul>
          <p>These stay in this browser. Clearing the site’s data removes them, and a guest key cannot be recovered after that.</p>
        </Part>
        <Part title="Who your browser talks to">
          <p>
            To read the ledger and send transactions it calls {[host(network.rpcUrl), host(network.horizonUrl), host(network.friendbotUrl)].filter(Boolean).join(", ")}
            {spare && `, and ${spare} if the first does not answer`}. They and our hosting provider see your IP address, as any website does. A wallet you connect has its own privacy terms.
          </p>
        </Part>
      </Doc>
    </>
  );
}
