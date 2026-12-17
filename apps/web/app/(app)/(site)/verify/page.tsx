import type { Metadata } from "next";
import { loadProofs } from "@orbitprop/sdk/node";
import { Verify } from "@/components/Verify";
import { Head } from "@/components/app/ui";
import { liveConfig } from "@/lib/config";
import { shared } from "@/lib/share";

export const metadata: Metadata = {
  title: "Verify",
  description: "Replay any account and compare the contracts’ code with its recorded hashes, in your browser.",
  ...shared("verify", "OrbitProp. Check us: replay any account in your browser."),
};

export default async function VerifyPage() {
  const { network, deployment } = await liveConfig();
  return (
    <>
      <Head title="Check us.">
        <p className="lead">
          Your browser reads everything on this page straight from the Stellar network. You still trust this page’s code, its list of contracts and the
          RPC at {new URL(network.rpcUrl).host}. To rule those out, run the same checks from our SDK or MCP server against an RPC you choose.
        </p>
      </Head>
      <Verify network={network} deployment={deployment} proofs={loadProofs(network)} />
    </>
  );
}
