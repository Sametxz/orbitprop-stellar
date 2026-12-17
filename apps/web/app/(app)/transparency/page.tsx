import type { Metadata } from "next";
import Link from "next/link";
import { Stage, challengeTotals, replacedPrograms } from "@orbitprop/sdk";
import { Contracts } from "@/components/app/Replaced";
import { Figure, Head, Section, TxLink } from "@/components/app/ui";
import { assetName } from "@/lib/catalog";
import { readBooks, readPlans } from "@/lib/chain";
import { liveConfig } from "@/lib/config";
import { explorer } from "@/lib/explorer";
import { clock, dateTime, day, short, tokens } from "@/lib/format";
import { cheatProofs } from "@/lib/proofs";

export const metadata: Metadata = {
  title: "Transparency",
  description: "Fees, reserves, rewards and pass rates of every challenge sold, read from the contract.",
};

const SHOWN = 20;

export default async function TransparencyPage() {
  const { network, deployment } = await liveConfig();
  const [plans, books] = await Promise.all([readPlans(network, deployment), readBooks(network, deployment)]);
  const { challenges, vault, held, readAt } = books;
  const asset = assetName(deployment);
  const contract = deployment.contracts.prop_challenge.id;
  const href = explorer(network, "contract", contract);
  const rewards = challenges.filter((c) => c.paid > 0n).sort((a, b) => (a.last_claim_at > b.last_claim_at ? -1 : 1));
  const planName = new Map(plans.map((p) => [p.id, p.name]));
  const rows = plans.map((p) => ({
    key: p.id,
    name: p.name,
    note: p.demo ? "demo prices" : "",
    t: challengeTotals(challenges.filter((c) => c.product === p.id)),
  }));
  // Plans kept off the catalogue, so that the table adds up.
  const others = challenges.filter((c) => !planName.has(c.product));
  if (others.length > 0) rows.push({ key: -1, name: "Others", note: "used by our tests", t: challengeTotals(others) });
  const covered = held >= vault.reserved;
  const share = (v: bigint) => (held > 0n ? `${Number((v * 10_000n) / held) / 100}%` : "0%");

  const cheats = cheatProofs();
  const replaced = replacedPrograms(deployment);

  return (
    <>
      <Head title="Every fee, reserve and reward.">
        <p className="lead">
          These figures are read from the contract, not from our records, at {clock(readAt)}. They cover every challenge it has sold.
        </p>
        <dl className="figures">
          <Figure label="Fees taken" hint={asset}>
            {tokens(vault.total_fees, 0)}
          </Figure>
          <Figure label="Set aside for traders" hint={asset}>
            {tokens(vault.reserved, 0)}
          </Figure>
          <Figure label="Rewards paid" hint={asset}>
            {tokens(vault.total_paid)}
          </Figure>
          <Figure label="Challenges sold">{challenges.length}</Figure>
        </dl>
      </Head>

      <Section tone="light" title={covered ? "The contract holds more than it owes." : "The contract holds less than it owes."}>
        <p className="lead">
          Each challenge’s maximum reward is set aside when it is sold, and the contract refuses a sale it cannot cover. What it holds is read from
          the {asset} ledger itself.
        </p>
        <div className="vault" role="img" aria-label={`Of ${tokens(held)} held, ${tokens(vault.reserved)} is set aside for traders.`}>
          <i style={{ width: share(vault.reserved) }} />
        </div>
        <dl className="figures">
          <Figure label="Held by the contract">{tokens(held)}</Figure>
          <Figure label="Set aside for traders" hint="the admin cannot withdraw it">
            {tokens(vault.reserved)}
          </Figure>
          <Figure label="Free" hint="backs new sales; the admin may withdraw it">
            {tokens(vault.free)}
          </Figure>
        </dl>
        <p className="after wrap-any">
          {href ? (
            <a className="link" href={href}>
              See the contract on the explorer
            </a>
          ) : (
            <span className="mono">{contract}</span>
          )}
        </p>
      </Section>

      <Section tone="night" title="How challenges end.">
        <div className="scroll">
          <table className="list">
            <thead>
              <tr>
                <th scope="col">Plan</th>
                <th scope="col" className="num">
                  Sold
                </th>
                <th scope="col" className="num">
                  In evaluation
                </th>
                <th scope="col" className="num">
                  Got funded
                </th>
                <th scope="col" className="num">
                  Funded now
                </th>
                <th scope="col" className="num">
                  Failed
                </th>
                <th scope="col" className="num">
                  Expired
                </th>
                <th scope="col" className="num">
                  Rewards paid
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ key, name, note, t }) => {
                return (
                  <tr key={key}>
                    <th scope="row">
                      <b>{name}</b>
                      {note && <span className="soft"> {note}</span>}
                    </th>
                    <td className="num">{t.challenges}</td>
                    <td className="num">{t.stages[Stage.Phase1] + t.stages[Stage.Phase2]}</td>
                    <td className="num">{t.everFunded}</td>
                    <td className="num">{t.stages[Stage.Funded]}</td>
                    <td className="num">{t.stages[Stage.Failed]}</td>
                    <td className="num">{t.stages[Stage.Expired]}</td>
                    <td className="num">{tokens(t.paid)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="soft small after">
          “Got funded” includes accounts that ended later. One that breaks a loss limit counts as failed, and one whose trader no longer uses it as
          expired, once that is recorded on chain, usually within minutes. Most of these challenges are our own tests; the product is on a test network.
        </p>
      </Section>

      <Section tone="night" title="Rewards.">
        {rewards.length === 0 ? (
          <p className="lead">No reward has been claimed from this contract yet.</p>
        ) : (
          <div className="scroll">
            <table className="list">
              <thead>
                <tr>
                  <th scope="col">Trader</th>
                  <th scope="col">Plan</th>
                  <th scope="col">Last claim</th>
                  <th scope="col" className="num">
                    Paid so far
                  </th>
                  <th scope="col">
                    <span className="sr">Certificate</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rewards.slice(0, SHOWN).map((c) => (
                  <tr key={c.id.toString()}>
                    <th scope="row">
                      <Link className="mono" href={`/trader/${c.trader}`}>
                        {short(c.trader)}
                      </Link>
                    </th>
                    <td>{planName.get(c.product) ?? "Test plan"}</td>
                    <td>{day(c.last_claim_at)}</td>
                    <td className="num">
                      {tokens(c.paid)} {asset}
                    </td>
                    <td className="num">
                      <Link className="link inline" href={`/certificate/${c.id}`}>
                        Certificate
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rewards.length > SHOWN && <p className="soft small after">The {SHOWN} most recent of {rewards.length}.</p>}
          </div>
        )}
      </Section>

      {cheats && (
        <Section tone="light" title="What we tried to cheat." id="attempts">
          <p className="lead">
            Transactions sent to the live testnet contracts on {dateTime(Date.parse(cheats.proofs.ranAt) / 1000)}, with fresh keys. What is not a caller’s to
            do, the contracts refused.
          </p>
          <div className="scroll">
            <table className="list attempts">
              <thead>
                <tr>
                  <th scope="col">Who tried what</th>
                  <th scope="col">Answer</th>
                  <th scope="col">On chain</th>
                </tr>
              </thead>
              <tbody>
                {cheats.proofs.attempts.map((a) => (
                  <tr key={a.id}>
                    <th scope="row">
                      <b>{a.who}</b> {a.tried}
                    </th>
                    <td>
                      {a.allowed ? "Allowed" : "Refused"}
                      <span>{a.outcome}</span>
                    </td>
                    <td>
                      <TxLink network={cheats.network} hash={a.tx} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="after">
            <Link className="link" href="/verify">
              Check the contracts and any account yourself
            </Link>
          </p>
        </Section>
      )}

      {replaced.length > 0 && (
        <Section tone="night" title="Contracts before these.">
          <p className="lead">
            Nobody can change a contract here, so every fix is a new contract. Those it replaced sell nothing any more. Challenges bought there go on by
            the rules they were sold with, and what was set aside for them stays there. The figures above leave them out.
          </p>
          <p className="after">
            Newest first: <Contracts network={network} ids={replaced} />
          </p>
        </Section>
      )}
    </>
  );
}
