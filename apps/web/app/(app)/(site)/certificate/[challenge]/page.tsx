import { cache } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Stage, challengeAccounts } from "@ordealprop/sdk";
import { Share } from "@/components/app/Share";
import { TxLink } from "@/components/app/ui";
import { assetName, displayName, percent } from "@/lib/catalog";
import { readChallenge, readPayouts } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { explorer } from "@/lib/explorer";
import { day, tokens } from "@/lib/format";
import { lastClaim } from "@/lib/payouts";
import { shared } from "@/lib/share";
import { STAGES } from "@/lib/standing";

const DEMO = "Demo plan: its prices were public in advance.";

type Props = { params: Promise<{ challenge: string }>; searchParams: Promise<{ on?: string | string[] }> };

/**
 * A challenge that passed both phases; certificates exist for no other. A shared link says `on` which contract,
 * and one to a contract that was replaced since must not show whoever has the same number now.
 */
const fundedChallenge = cache(async (id: string, on?: string | string[]) => {
  if (!/^\d{1,18}$/.test(id)) return undefined;
  const { network, deployment } = await liveConfig();
  if (on !== undefined && on !== deployment.contracts.prop_challenge.id) return undefined;
  const found = await readChallenge(network, deployment, BigInt(id));
  if (!found || found.challenge.funded_at === 0n) return undefined;
  return { ...found, network, deployment, demo: found.product.oracle === deployment.contracts.demo_oracle?.id };
});

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const f = await fundedChallenge((await params).challenge, (await searchParams).on);
  if (!f) return { title: "Certificate not found" };
  const name = displayName(f.product.name);
  const paid = f.challenge.paid > 0n ? ` ${tokens(f.challenge.paid)} ${assetName(f.deployment)} paid by contract.` : "";
  return {
    title: `Funded on ${name}`,
    description: `Passed both phases of the OrdealProp ${name} challenge on ${day(f.challenge.funded_at)}.${paid}${f.demo ? ` ${DEMO}` : ""}`,
    ...shared(`funded-${name.toLowerCase()}`, `Funded on the OrdealProp ${name} challenge. The contract decided, and anyone can check it.`),
  };
}

export default async function CertificatePage({ params, searchParams }: Props) {
  const f = await fundedChallenge((await params).challenge, (await searchParams).on);
  if (!f) notFound();
  const { challenge: c, product, network, deployment, demo } = f;
  const name = displayName(product.name);
  const contract = deployment.contracts.prop_challenge.id;
  const href = explorer(network, "contract", contract);
  const claim = lastClaim(await readPayouts(network, deployment, c.trader, c.last_claim_at), c);
  return (
    <section className="head on-dark certificate">
      <svg className="limb" viewBox="0 0 900 900" aria-hidden="true">
        <circle cx="450" cy="450" r="448" fill="#0b1517" />
        <path d="M450 2A448 448 0 0 0 450 898" fill="none" stroke="#f6f1ea" strokeWidth="2.5" />
      </svg>
      <div className="wrap">
        <p className="t3">OrdealProp {name} challenge</p>
        <h1>Funded.</h1>
        <p className="lead">
          Made +{percent(product.rules.p1_bps)} on one simulated account of {tokens(product.limits.start, 0)} and +{percent(product.rules.p2_bps)} on the
          next, without falling below their loss limits.{demo && ` ${DEMO}`}
        </p>
        <dl>
          <div>
            <dt>Trader</dt>
            <dd className="mono wrap-any">
              <Link href={`/trader/${c.trader}`}>{c.trader}</Link>
            </dd>
          </div>
          <div>
            <dt>Funded on</dt>
            <dd>{day(c.funded_at)}</dd>
          </div>
          <div>
            <dt>Rewards paid</dt>
            <dd>
              {tokens(c.paid)} {assetName(deployment)}
              {claim && (
                <>
                  , the last in <TxLink network={network} hash={claim} />
                </>
              )}
            </dd>
          </div>
          <div>
            <dt>The account now</dt>
            <dd>{c.stage === Stage.Failed ? "Ended below a loss limit later" : c.stage === Stage.Expired ? "Ended later, as it was no longer used" : "Open"}</dd>
          </div>
          <div>
            <dt>Recorded by</dt>
            <dd className="mono wrap-any">
              {href ? <a href={href}>{contract}</a> : contract}
            </dd>
          </div>
          <div>
            <dt>Challenge</dt>
            <dd>#{c.id.toString()}</dd>
          </div>
        </dl>
        <div className="row">
          <Share title={`Funded on the OrdealProp ${name} challenge`} on={contract} />
          {challengeAccounts(c).map((p) => (
            <Link key={p.stage} className="link" href={`/verify?account=${p.account}`}>
              Verify {p.stage === Stage.Funded ? "the funded account" : STAGES[p.stage].toLowerCase()}
            </Link>
          ))}
        </div>
        <p className="small soft">
          This page is read from the contract each time it opens. Trading is simulated, on Stellar {network.name}; test assets have no value.
        </p>
      </div>
    </section>
  );
}
