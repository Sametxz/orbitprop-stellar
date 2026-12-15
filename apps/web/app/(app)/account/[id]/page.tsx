import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Desk } from "@/components/app/Desk";
import { displayName } from "@/lib/catalog";
import { readChallenge } from "@/lib/chain";
import { liveConfig } from "@/lib/config";

type Props = { params: Promise<{ id: string }> };

async function challengeOf({ params }: Props) {
  const { id } = await params;
  if (!/^\d{1,18}$/.test(id)) return undefined;
  const { network, deployment } = await liveConfig();
  return readChallenge(network, deployment, BigInt(id));
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const found = await challengeOf(props);
  return { title: found ? `${displayName(found.product.name)} challenge #${found.challenge.id}` : "Challenge not found" };
}

export default async function AccountPage(props: Props) {
  const found = await challengeOf(props);
  if (!found) notFound();
  return <Desk id={found.challenge.id} product={found.product} />;
}
