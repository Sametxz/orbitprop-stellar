import type { ModuleInterface } from "@creit.tech/stellar-wallets-kit/types";
import { TESTNET_PASSPHRASE, guestWallet, isTestNetwork, savedGuest, type Network, type Signer } from "@ordealprop/sdk";
import "./old-keys.ts";

/** A way to sign, as the connect dialog lists it. */
export interface WalletOption {
  id: string;
  name: string;
  about: string;
  /** Where to get it. */
  url?: string;
  /** Signs in a window of its own, so browsers want one click per signature. */
  readonly popup?: boolean;
}

interface KitWallet extends WalletOption {
  load: () => Promise<ModuleInterface>;
  /** Works on any network it is told, so also on a local one, and can tell which one it is on. */
  anyNetwork?: boolean;
  /** What its "no" can mean besides the person's own. */
  no?: string;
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
    url: "https://wallet.xbull.app",
    // Its extension answers without a window.
    get popup() {
      return typeof window === "undefined" || !("xBullSDK" in window);
    },
    no: "If you did not: xBull refuses by itself when it does not hold this address for testnet.",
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
    load: async () => rabet(new (await import("@creit.tech/stellar-wallets-kit/modules/rabet")).RabetModule()),
  },
];

export function walletOptions(network: Network): WalletOption[] {
  const kit = network.networkPassphrase === TESTNET_PASSPHRASE ? KIT : KIT.filter((w) => w.anyNetwork);
  return isTestNetwork(network) ? [GUEST, ...kit] : kit;
}

const savedKey = (network: Network) => `ordeal:wallet:${network.name}`;
const isAccount = (address: unknown): address is string => typeof address === "string" && /^G[A-Z2-7]{55}$/.test(address);

/** Ask the wallet for its address. */
export const connectWallet = (network: Network, id: string): Promise<Connection> => (id === GUEST.id ? connectGuest(network) : connectKit(network, id));

/** Use this wallet the next time too, in this browser. */
export function rememberWallet(network: Network, { wallet, signer }: Connection): void {
  localStorage.setItem(savedKey(network), JSON.stringify({ id: wallet.id, address: signer.address }));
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
  if (saved.id === GUEST.id) {
    const signer = savedGuest(network, localStorage);
    return signer && { wallet: GUEST, signer };
  }
  const wallet = KIT.find((w) => w.id === saved.id);
  if (!wallet || !isAccount(saved.address)) return undefined;
  return { wallet, signer: kitSigner(network, wallet, wallet.load(), saved.address) };
}

/**
 * Forget the choice, and the one-click keys with it: after this nothing here
 * trades any more. A guest key stays in the browser: it may own challenges.
 */
export function forgetWallet(network: Network): void {
  localStorage.removeItem(savedKey(network));
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!);
  for (const key of keys) if (key.startsWith(`ordeal:session:${network.name}:`)) localStorage.removeItem(key);
}

/** The guest key's secret, for a backup. */
export function guestSecret(network: Network): string | undefined {
  return localStorage.getItem(`ordeal:guest:${network.name}`) ?? undefined;
}

async function connectGuest(network: Network): Promise<Connection> {
  return { wallet: GUEST, signer: await guestWallet(network, localStorage).connect() };
}

async function connectKit(network: Network, id: string): Promise<Connection> {
  const wallet = KIT.find((w) => w.id === id);
  if (!wallet) throw new Error("This wallet is not supported.");
  const kit = await wallet.load();
  if (!(await kit.isAvailable().catch(() => false))) throw new WalletMissing(wallet.name);
  let address: string;
  try {
    ({ address } = await answered(() => kit.getAddress()));
  } catch (e) {
    throw walletError(wallet, e, "connect");
  }
  if (!isAccount(address)) throw new Error(`${wallet.name} did not share an address that this site can use.`);
  const other = await otherNetwork(network, wallet, kit);
  if (other) throw new Error(`${wallet.name} is on ${other}. Switch it to ${network.name} and connect again.`);
  return { wallet, signer: kitSigner(network, wallet, Promise.resolve(kit), address) };
}

/** The network the wallet is on, if it can tell and it is not ours. The others are told when they sign. */
async function otherNetwork(network: Network, wallet: KitWallet, kit: ModuleInterface): Promise<string | undefined> {
  if (!wallet.anyNetwork) return undefined;
  const at = await kit.getNetwork().catch(() => undefined);
  return at?.networkPassphrase && at.networkPassphrase !== network.networkPassphrase ? at.network || "another network" : undefined;
}

function kitSigner(network: Network, wallet: KitWallet, kit: Promise<ModuleInterface>, address: string): Signer {
  kit.catch(() => undefined); // reported when it is used
  return {
    address,
    async signTransaction(xdr, opts) {
      const k = await kit;
      // On another network Varial shows a warning and no way to sign, and then answers with a plain "no".
      const other = await otherNetwork(network, wallet, k);
      if (other) throw new Error(`${wallet.name} is on ${other}, so nothing was sent. Switch it to ${network.name} and try again.`);
      try {
        const r = await answered(() => k.signTransaction(xdr, { networkPassphrase: opts?.networkPassphrase, address }));
        if (!r.signedTxXdr) throw new Error("nothing was signed");
        return { signedTxXdr: r.signedTxXdr, signerAddress: r.signerAddress ?? address };
      } catch (e) {
        throw walletError(wallet, e);
      }
    },
    async signAuthEntry(entry, opts) {
      try {
        const r = await (await kit).signAuthEntry(entry, { networkPassphrase: opts?.networkPassphrase, address });
        return { signedAuthEntry: r.signedAuthEntry, signerAddress: r.signerAddress ?? address };
      } catch (e) {
        throw walletError(wallet, e);
      }
    },
  };
}

/** Rabet refuses with `{ error: "user-rejected" }`, of which the kit's adapter makes "Unhandled error from the wallet". */
function rabet(kit: ModuleInterface): ModuleInterface {
  const { rabet } = window as unknown as { rabet?: Record<"connect" | "sign", (...args: string[]) => Promise<{ publicKey: string; xdr: string }>> };
  if (!rabet) return kit;
  const ask = async <T>(request: () => Promise<T>): Promise<T> => {
    try {
      return await request();
    } catch (e) {
      const said = (e as { error?: unknown } | undefined)?.error;
      if (typeof said !== "string") throw e;
      if (said === "user-rejected") throw { code: -4, message: said };
      throw { code: -1, message: said === "not-connected" ? "the account chosen in it is not the one you connected here. Choose that one, or connect again" : said };
    }
  };
  kit.getAddress = () => ask(async () => ({ address: (await rabet.connect()).publicKey }));
  kit.signTransaction = (xdr) => ask(async () => ({ signedTxXdr: (await rabet.sign(xdr, "testnet")).xdr }));
  return kit;
}

/** How long a wallet may take to answer: a transaction it signs later is too old to land. */
const ANSWER_MS = 3 * 60_000;
const waiting = new Set<() => void>();

/** Give up the requests that a wallet has not answered. What it answers later is not used, so nothing is sent. */
export function stopWaiting(): void {
  for (const stop of waiting) stop();
}

/**
 * Run a request of a wallet. Their libraries wait for ever when the browser
 * blocks the wallet's window, when the reader closes it, or when an extension
 * does not answer. This ends the request instead, so that the page is never
 * stuck.
 */
export async function answered<T>(request: () => Promise<T>, host: Pick<Window, "open"> = window, every = 500): Promise<T> {
  const open = host.open;
  let opened: Window | null | undefined;
  host.open = (...args) => (opened = open.apply(host, args));
  const given = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  let stop = () => {};
  const gone = new Promise<never>((_, reject) => {
    stop = () => reject(new Error("you stopped waiting for its answer"));
    let closedFor = 0;
    timer = setInterval(() => {
      if (opened === null) reject(new Error("the browser blocked its window. Allow pop-ups for this site, then try again"));
      // The answer arrives as the window closes: allow it a moment.
      else if (opened?.closed && ++closedFor * every >= 1_500) reject({ code: -4, message: "window closed" });
      else if (Date.now() - given > ANSWER_MS) reject(new Error("no answer for three minutes"));
    }, every);
  });
  waiting.add(stop);
  try {
    return await Promise.race([request(), gone]);
  } finally {
    waiting.delete(stop);
    clearInterval(timer);
    host.open = open;
  }
}

/** The wallet is not in this browser, or no longer. */
export class WalletMissing extends Error {
  constructor(name: string) {
    super(`${name} was not found in this browser. Install it, or turn its extension on, then reload this page.`);
  }
}

/**
 * What went wrong in a wallet, for the reader. Wallets throw
 * `{ code, message }`; -4 is SEP-43's code for a user's "no", and xBull's
 * library ends with "no elements in sequence" when its window is closed.
 */
export function walletError({ name, no }: Pick<KitWallet, "name" | "no">, e: unknown, what: "connect" | "sign" = "sign"): Error {
  const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof message === "string" ? message : typeof e === "string" ? e : "";
  const nothing = what === "sign" ? " Nothing was sent." : "";
  if (code === -4 || /reject|declin|denied|cancel|no elements in sequence/i.test(text)) {
    return new Error(what === "connect" ? `You declined in ${name}, so it is not connected.` : [`You declined in ${name}.${nothing}`, no].filter(Boolean).join(" "));
  }
  if (/is not (connected|installed)/i.test(text)) return new WalletMissing(name);
  if (!text) return new Error(`${name} could not ${what}.${nothing}`);
  return new Error(`${name}: ${text.replace(/\.$/, "")}.${nothing}`);
}
