import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Stage, isAccountAddress, isOver } from "@orbitprop/sdk";
import { OnReplaced } from "@/components/app/Replaced";
import { Track } from "@/components/app/Track";
import { Figure, Head } from "@/components/app/ui";
import { assetName, displayName } from "@/lib/catalog";
import { readBefore, readTrader } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { explorer } from "@/lib/explorer";
import { day, short, tokens } from "@/lib/format";
import { STAGES, standing } from "@/lib/standing";

type Props = { params: Promise<{ address: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { address } = await params;
  if (!isAccountAddress(address)) return { title: "Trader not found" };
  return { title: `Trader ${short(address)}`, description: `The challenges of ${short(address)}, read from the contract.`, robots: { index: false } };
}

/** A trader's public record. Everything on it is public on the ledger. */
export default async function TraderPage({ params }: Props) {
  const { address } = await params;
  if (!isAccountAddress(address)) notFound();
  const { network, deployment } = await liveConfig();
  const [rows, before] = await Promise.all([readTrader(network, deployment, address), readBefore(network, deployment, address)]);
  const asset = assetName(deployment);
  const funded = rows.filter((r) => r.challenge.funded_at > 0n).length;
  const paid = rows.reduce((a, r) => a + r.challenge.paid, 0n);
  const href = explorer(network, "account", address);
  return (
    <>
      <Head title={short(address)} slim>
        <p className="soft wrap-any mono">{href ? <a href={href}>{address}</a> : address}</p>
        <dl className="figures">
          <Figure label="Challenges">{rows.length}</Figure>
          <Figure label="Got funded">{funded}</Figure>
          <Figure label="Open now">{rows.filter((r) => !isOver(r.evaluation.stage)).length}</Figure>
          <Figure label="Rewards paid" hint={asset}>
            {tokens(paid)}
          </Figure>
        </dl>
      </Head>
      <section className="block on-dark">
        <div className="wrap">
          {rows.length === 0 && (
            <p className="lead">
              {before?.length === 0 ? "This address has not bought a challenge." : "This address has bought no challenge from the current contracts."}
            </p>
          )}
          <ul className="challenges">
            {rows.map(({ challenge: c, product, evaluation, summary }) => {
              const s = standing(product.product, evaluation.stage, summary);
              const over = isOver(evaluation.stage);
              const how = evaluation.stage === Stage.Expired ? "Ended, as it was no longer used" : "Ended below a loss limit";
              return (
                <li key={c.id.toString()}>
                  <div className="who">
                    <h2>{displayName(product.product.name)}</h2>
                    <p>
                      {STAGES[evaluation.stage]}
                      <span className="soft">
                        {" "}
                        #{c.id.toString()}, bought {day(c.joined_at)}
                      </span>
                    </p>
                  </div>
                  <div className="sum">
                    <span className="soft small">{over ? "Last balance" : "Equity"}</span>
                    <b>{tokens(over ? s.balance : s.equity)}</b>
                  </div>
                  {over ? (
                    <p className="soft">
                      {how}
                      {c.funded_at > 0n && ", after it was funded"}.
                    </p>
                  ) : (
                    <Track product={product.product} s={s} />
                  )}
                  <div className="go">
                    <Link className="link" href={`/account/${c.id}`}>
                      See the account
                    </Link>
                    {c.funded_at > 0n && (
                      <Link className="link" href={`/certificate/${c.id}`}>
                        Certificate
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <OnReplaced network={network} bought={before ?? []} />
        </div>
      </section>
    </>
  );
}
