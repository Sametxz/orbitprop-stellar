import type { Metadata } from "next";
import { paymentAsset } from "@ordealprop/sdk";
import { Doc, Part } from "@/components/app/Doc";
import { Head } from "@/components/app/ui";
import { liveConfig } from "@/lib/config";
import { explorer } from "@/lib/explorer";
import { questions } from "@/lib/faq";

export const metadata: Metadata = { title: "Questions", description: "Answers about fees, rewards, prices, wallets and loss limits." };

export default async function FaqPage() {
  const { network, deployment } = await liveConfig();
  const c = deployment.contracts;
  const all = questions({
    venue: explorer(network, "contract", c.venue.id),
    prices: c.reflector_adapter && explorer(network, "contract", c.reflector_adapter.id),
    code: paymentAsset(deployment).code,
  });
  return (
    <>
      <Head title="Questions." slim />
      <Doc tone="light">
        {all.map(({ q, a }) => (
          <Part key={q} title={q}>
            <p>{a}</p>
          </Part>
        ))}
      </Doc>
    </>
  );
}
