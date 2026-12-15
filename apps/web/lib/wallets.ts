import type { ModuleInterface } from "@creit.tech/stellar-wallets-kit/types";
import { TESTNET_PASSPHRASE, guestWallet, isTestNetwork, type Network, type Signer } from "@orbitprop/sdk";

/** A way to sign, as the connect dialog lists it. */
export interface WalletOption {
  id: string;
  name: string;
  about: string;
  /** Where to get it. */
  url?: string;
  /** Signs in a window of its own, so browsers want one click per signature. */
  popup?: boolean;
}

interface KitWallet extends WalletOption {
  load: () => Promise<ModuleInterface>;
  /** Works on any network it is told, so also on a local one. */
  anyNetwork?: boolean;
}

/** A connected wallet. */
export interface Connection {
  wallet: WalletOption;
  signer: Signer;
}

const GUEST: WalletOption = {
  id: "guest",
  name: "Guest key",
  about: "Try it without a wallet. A key is made and kept in this browser and gets free test XLM.",
};

// Each wallet's code is loaded when it is first used. The kit's own dialog is
// not used; only its adapters to the wallets are.
const KIT: KitWallet[] = [
  {
    id: "varial",
    name: "Varial",
    about: "Formerly Freighter. Browser extension.",
    url: "https://varialwallet.com",
    anyNetwork: true,
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/varial")).VarialModule(),
  },
  {
    id: "xbull",
    name: "xBull",
    about: "Extension or web wallet, in its own window.",
    url: "https://xbull.app",
    popup: true,
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/xbull")).xBullModule(),
  },
  {
    id: "albedo",
    name: "Albedo",
    about: "Web wallet, in its own window.",
    url: "https://albedo.link",
    popup: true,
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/albedo")).AlbedoModule(),
  },
  {
    id: "hana",
    name: "Hana",
    about: "Browser extension.",
    url: "https://hanawallet.io",
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/hana")).HanaModule(),
  },
  {
    id: "rabet",
    name: "Rabet",
    about: "Browser extension.",
    url: "https://rabet.io",
    load: async () => new (await import("@creit.tech/stellar-wallets-kit/modules/rabet")).RabetModule(),
  },
];

export function walletOptions(network: Network): WalletOption[] {
  const kit = network.networkPassphrase === TESTNET_PASSPHRASE ? KIT : KIT.filter((w) => w.anyNetwork);
  return isTestNetwork(network) ? [GUEST, ...kit] : kit;
}

const savedKey = (network: Network) => `orbit:wallet:${network.name}`;

/** Ask the wallet for its address and remember the choice in this browser. */
export async function connectWallet(network: Network, id: string): Promise<Connection> {
  const c = id === GUEST.id ? await connectGuest(network) : await connectKit(network, id);
  localStorage.setItem(savedKey(network), JSON.stringify({ id, address: c.signer.address }));
  return c;
}

/**
 * The wallet used last time, without asking it anything: it is asked when
 * something needs a signature.
 */
export async function restoreWallet(network: Network): Promise<Connection | undefined> {
  let saved: { id?: unknown; address?: unknown };
  try {
    saved = JSON.parse(localStorage.getItem(savedKey(network)) ?? "{}") ?? {};
  } catch {
    return undefined;
  }
  if (saved.id === GUEST.id) return connectGuest(network);
  const wallet = KIT.find((w) => w.id === saved.id);
  if (!wallet || typeof saved.address !== "string" || !/^G[A-Z2-7]{55}$/.test(saved.address)) return undefined;
  return { wallet, signer: kitSigner(wallet, wallet.load(), saved.address) };
}

/** Forget the choice. A guest key stays in the browser: it may own challenges. */
export function forgetWallet(network: Network): void {
  localStorage.removeItem(savedKey(network));
}

/** The guest key's secret, for a backup. */
export function guestSecret(network: Network): string | undefined {
  return localStorage.getItem(`orbit:guest:${network.name}`) ?? undefined;
}

async function connectGuest(network: Network): Promise<Connection> {
  return { wallet: GUEST, signer: await guestWallet(network, localStorage).connect() };
}

async function connectKit(network: Network, id: string): Promise<Connection> {
  const wallet = KIT.find((w) => w.id === id);
  if (!wallet) throw new Error("This wallet is not supported.");
  const kit = await wallet.load();
  if (!(await kit.isAvailable().catch(() => false))) {
    throw new Error(`${wallet.name} was not found in this browser. Install it, or reload the page if you just did.`);
  }
  let address: string;
  try {
    ({ address } = await kit.getAddress());
  } catch (e) {
    throw walletError(wallet.name, e);
  }
  if (!address) throw new Error(`${wallet.name} did not share an address.`);
  // Varial can tell which network it is on; the others are told when they sign.
  if (wallet.anyNetwork) {
    const at = await kit.getNetwork().catch(() => undefined);
    if (at?.networkPassphrase && at.networkPassphrase !== network.networkPassphrase) {
      throw new Error(`${wallet.name} is on ${at.network || "another network"}. Switch it to ${network.name} and connect again.`);
    }
  }
  return { wallet, signer: kitSigner(wallet, Promise.resolve(kit), address) };
}

function kitSigner(wallet: WalletOption, kit: Promise<ModuleInterface>, address: string): Signer {
  kit.catch(() => undefined); // reported when it is used
  return {
    address,
    async signTransaction(xdr, opts) {
      try {
        const r = await (await kit).signTransaction(xdr, { networkPassphrase: opts?.networkPassphrase, address });
        if (!r.signedTxXdr) throw new Error("nothing was signed");
        return { signedTxXdr: r.signedTxXdr, signerAddress: r.signerAddress ?? address };
      } catch (e) {
        throw walletError(wallet.name, e);
      }
    },
    async signAuthEntry(entry, opts) {
      try {
        const r = await (await kit).signAuthEntry(entry, { networkPassphrase: opts?.networkPassphrase, address });
        return { signedAuthEntry: r.signedAuthEntry, signerAddress: r.signerAddress ?? address };
      } catch (e) {
        throw walletError(wallet.name, e);
      }
    },
  };
}

/** Wallets throw `{ code, message }`; -4 is SEP-43's code for a user's "no". */
export function walletError(name: string, e: unknown): Error {
  const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof message === "string" ? message : typeof e === "string" ? e : "";
  if (code === -4 || /reject|declin|denied|cancel/i.test(text)) return new Error(`You declined in ${name}. Nothing was sent.`);
  return new Error(text ? `${name}: ${text}` : `${name} could not sign.`);
}
