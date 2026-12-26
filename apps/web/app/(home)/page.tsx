import { paymentAsset } from "@ordealprop/sdk";
import { Landing } from "@/components/landing/Landing";
import { DRAWN_PROOFS, type Attempt } from "@/components/landing/Proofs";
import { readPlans, readXlmPrices } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { explorer } from "@/lib/explorer";
import { cheatProofs } from "@/lib/proofs";
import { contractList } from "@/lib/site";

// Plans, prices and contract ids are read when the page is asked for.
export const dynamic = "force-dynamic";

/** The cheat attempts the page draws. */
function cheatAttempts() {
  const cheats = cheatProofs();
  if (!cheats) return undefined;
  const { network, proofs } = cheats;
  const attempts = DRAWN_PROOFS.flatMap((id): Attempt[] => {
    const a = proofs.attempts.find((x) => x.id === id);
    return a ? [{ id, tx: a.tx, href: explorer(network, "tx", a.tx) }] : [];
  });
  if (attempts.length !== DRAWN_PROOFS.length) return undefined;
  const day = new Date(proofs.ranAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return { day, attempts };
}

export default async function Home() {
  const { network, deployment } = await liveConfig();
  const plans = await readPlans(network, deployment).catch((e) => {
    console.error("plans", e);
    return [];
  });
  const c = deployment.contracts;
  return (
    <Landing
      plans={plans}
      xlm={await readXlmPrices(network, deployment, plans)}
      code={paymentAsset(deployment).code}
      network={network.name}
      links={{ venue: explorer(network, "contract", c.venue.id), prices: c.reflector_adapter && explorer(network, "contract", c.reflector_adapter.id) }}
      contracts={contractList(network, deployment)}
      proofs={cheatAttempts()}
    />
  );
}
