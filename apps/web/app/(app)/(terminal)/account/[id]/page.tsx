import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Terminal } from "@/components/terminal/Terminal";
import { displayName } from "@/lib/catalog";
import { readChallenge, readStart } from "@/lib/chain";
import { liveConfig } from "@/lib/config";

type Props = { params: Promise<{ id: string }> };

async function challengeOf({ params }: Props) {
  const { id } = await params;
  if (!/^\d{1,18}$/.test(id)) return undefined;
  const { network, deployment } = await liveConfig();
  const found = await readChallenge(network, deployment, BigInt(id));
  return found && { ...found, start: await readStart(network, deployment, found.challenge) };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const found = await challengeOf(props);
  return { title: found ? `${displayName(found.product.name)} challenge #${found.challenge.id}` : "Challenge not found", robots: { index: false } };
}

export default async function AccountPage(props: Props) {
  const found = await challengeOf(props);
  if (!found) notFound();
  return <Terminal id={found.challenge.id} product={found.product} start={found.start} />;
}
