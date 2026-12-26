import type { Metadata } from "next";
import { Figure, Head, Section } from "@/components/app/ui";
import { assetName } from "@/lib/catalog";
import { liveConfig } from "@/lib/config";
import { explorer } from "@/lib/explorer";
import { clock, dateTime, duration } from "@/lib/format";
import { HelpButton } from "@/components/app/Health";
import { siteStatus } from "@/lib/health";
import { unread } from "@/lib/status";

export const metadata: Metadata = {
  title: "Status",
  description: "Whether prices, keeper and vault are on time, worked out from the chain when you ask.",
};

const TITLE = { ok: "Everything is on time.", soon: "Everything is on time.", bad: "Something is late." } as const;
const amount = (v: string) => Math.floor(Number(v)).toLocaleString("en-US");
const ago = (at: number, then: number) => {
  const s = Math.max(0, at - then);
  return s < 90 ? `${s} seconds before` : `${Math.round(s / 60).toLocaleString("en-US")} minutes before`;
};

export default async function StatusPage() {
  const { network, deployment } = await liveConfig();
  const s = (await siteStatus()) ?? unread();
  const asset = assetName(deployment);
  const keeper = s.keeper && explorer(network, "account", s.keeper.address);
  return (
    <>
      <Head title={TITLE[s.level]}>
        <p className="lead">
          {s.at > 0 ? <>Worked out from the chain as of {clock(s.at)}, not from what our programs say of themselves.</> : <>The network does not answer, so there is nothing to show.</>}
        </p>
        {s.warnings.length > 0 && (
          <ul className="warnings">
            {s.warnings.map((w) => (
              <li key={w.code} className={w.level === "bad" ? "note bad" : "note"}>
                {w.text}
              </li>
            ))}
          </ul>
        )}
      </Head>
      {s.at > 0 && (
        <Section tone="light" title="What runs by itself.">
          <dl className="figures">
            {s.price && (
              <Figure label="Last price on chain" hint={s.price.late > 0 ? `the next one is ${duration(s.price.late)} late` : "the average of the five minutes after it"} tone={s.price.late > 420 ? "bad" : undefined}>
                {clock(s.price.last)}
              </Figure>
            )}
            {/* As the venue counts them: also those of a phase that is over, and of a challenge that ended unused. */}
            <Figure label="Accounts open in the venue" hint={`${s.accounts.late.length > 0 ? `${s.accounts.late.length} of them` : "none of them"} behind; those no longer used count too`} tone={s.accounts.late.length > 0 ? "bad" : undefined}>
              {s.accounts.active}
            </Figure>
            {s.keeper && (
              <Figure label="Our keeper’s last transaction" hint={keeper ? <a href={keeper}>{`holds ${amount(s.keeper.xlm)} test XLM`}</a> : `holds ${amount(s.keeper.xlm)} XLM`}>
                {s.keeper.lastSent ? ago(s.at, s.keeper.lastSent) : "unknown"}
              </Figure>
            )}
            <Figure label="Free in the vault" hint={asset}>
              {amount(s.vault.free)}
            </Figure>
            {s.storage && (
              <Figure label="Stored on the test network" hint={`of ${(s.storage.target / 1e9).toFixed(1)} GB; above that, storing costs many times more`} tone={s.storage.price > 1 ? "bad" : undefined}>
                {(s.storage.bytes / 1e9).toFixed(2)} GB
              </Figure>
            )}
          </dl>
          <div className="scroll after">
            <table className="list">
              <thead>
                <tr>
                  <th scope="col">Plan</th>
                  <th scope="col" className="num">
                    Can still be sold
                  </th>
                </tr>
              </thead>
              <tbody>
                {s.plans.map((p) => (
                  <tr key={p.slug}>
                    <th scope="row">
                      <b>{p.name}</b>
                    </th>
                    <td className="num">{p.left === null ? "any number" : p.left === 0 ? "sold out" : p.left.toLocaleString("en-US")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}
      <Section tone="night" title="What happens if our keeper stops.">
        <p className="lead">
          Nothing is decided by it. Anybody may write a price that Reflector has published, and anybody may write what it means for an account; the contract
          comes to the same result whoever does it and when. While ours is more than ten minutes late, a button here and on every page lets you do it in its
          place, with a key that your browser makes for that and fills with free test XLM, never one of yours. Reflector keeps a price for about a day, so that
          is how long nobody at all would have to come by before one is lost.
        </p>
        <HelpButton className="btn ink" />
        <p className="after">
          For programs: <a className="link" href="/api/status">/api/status</a>
          {s.at > 0 && <>, last read {dateTime(s.at)}</>}.
        </p>
      </Section>
    </>
  );
}
