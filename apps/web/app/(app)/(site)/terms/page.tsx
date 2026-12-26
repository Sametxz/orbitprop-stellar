import type { Metadata } from "next";
import Link from "next/link";
import { Doc, Part } from "@/components/app/Doc";
import { Head } from "@/components/app/ui";
import { assetName } from "@/lib/catalog";
import { liveConfig } from "@/lib/config";

export const metadata: Metadata = { title: "Terms", description: "The terms for using OrdealProp on a test network." };

export default async function TermsPage() {
  const asset = assetName((await liveConfig()).deployment);
  return (
    <>
      <Head title="Terms." slim>
        <p className="soft">Last changed 17 December 2026</p>
      </Head>
      <Doc tone="light">
        <Part title="What this is">
          <p>
            OrdealProp is a demonstration of simulated trading challenges on a test network. It is an evaluation of trading skill on simulated
            accounts. No order reaches a market, and nobody trades or manages money for you.
          </p>
        </Part>
        <Part title="Nothing here has value">
          <p>
            Fees and rewards are {asset}, which has no monetary value and cannot be redeemed. Do not send real assets to any address shown here. The
            test network can be reset, and with it every account, reserve and reward.
          </p>
        </Part>
        <Part title="What a purchase is">
          <p>
            Buying a challenge calls a contract that takes the fee, sets a maximum reward aside and opens an account with the plan’s{" "}
            <Link href="/rules">rules</Link>. The contract’s code decides the outcome. If this site and the contract disagree, the contract’s result
            stands.
          </p>
          <p>The fee is not refunded, whatever the result of the challenge.</p>
          <p>
            A challenge also ends when its account goes unused for the time its plan sets. The <Link href="/rules">rules</Link> say how long that is.
          </p>
          <p>
            If newer contracts replace these, a challenge on the old ones keeps its rules and its reserve on chain, but you can no longer trade it
            from this site.
          </p>
        </Part>
        <Part title="Your wallet">
          <p>
            You are responsible for your keys and for what they sign, including a guest key, the one-click key and an agent you give access to. We cannot recover a key, reverse a transaction or move an account to
            another address. A guest key lives only in your browser: clear the browser’s data and it is gone.
          </p>
        </Part>
        <Part title="No advice">
          <p>Nothing here is investment, financial, legal or tax advice, or an offer of any security or financial service.</p>
        </Part>
        <Part title="No warranty">
          <p>
            The service is provided as it is. The contracts have not been audited by an outside firm. The service may contain errors, change or stop at
            any time, and we are not liable for a loss that comes from using it, as far as the law allows.
          </p>
        </Part>
        <Part title="Fair use">
          <p>Do not use this site to attack the network or other people. Trying to break the contracts’ rules on test accounts is welcome.</p>
        </Part>
      </Doc>
    </>
  );
}
