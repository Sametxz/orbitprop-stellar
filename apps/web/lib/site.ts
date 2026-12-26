import type { Deployment, Network } from "@ordealprop/sdk";
import type { FooterContract } from "../components/SiteFooter.tsx";
import { explorer } from "./explorer.ts";

/** The contracts behind this deployment, as the footer lists them. */
export function contractList(network: Network, d: Deployment): FooterContract[] {
  const c = d.contracts;
  const row = (label: string, id: string | undefined) => (id ? [{ label, id, href: explorer(network, "contract", id) }] : []);
  return [
    ...row("Trading venue, no admin", c.venue.id),
    ...row("Challenge program and vault", c.prop_challenge.id),
    ...row("Price adapter", c.reflector_adapter?.id),
    ...row("Reflector feed", c.reflector_adapter?.source === c.demo_oracle?.id ? undefined : c.reflector_adapter?.source),
    ...row("Demo prices (Sprint)", c.demo_oracle?.id),
  ];
}
