import { TESTNET_PASSPHRASE, type Network } from "@ordealprop/sdk";

/** Stellar Expert page of a contract, transaction or account; none for a local network. */
export function explorer(network: Network, kind: "contract" | "tx" | "account", id: string): string | undefined {
  return network.networkPassphrase === TESTNET_PASSPHRASE ? `https://stellar.expert/explorer/testnet/${kind}/${id}` : undefined;
}
