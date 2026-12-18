// Browser wallets, played by a test.
//
// No extension is installed and no window reaches a wallet's own site. Each
// wallet is answered for at the border where the real one answers, so the
// page, the adapters of the wallets kit and the libraries under them run
// unchanged:
//
//   Varial   window messages, as its content script relays them
//   Hana     the object it puts on the page
//   Rabet    the object it puts on the page
//   xBull    its extension's object, or the page it opens in a window
//   Albedo   the page it opens in a window
//
// What a wallet sends was taken from its public source (Varial 5.54.0, Rabet
// 1.8.0, xBull 1.40.0) or from its live page (xBull and Albedo, 17 Dec 2026).
// Hana documents no errors, so the text of its "no" is a guess.
//
// Signing happens here, in Node, with keys made for the test.

import { realpathSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";
import type { BrowserContext } from "playwright-core";

/** A key the wallet holds. `keypairSigner` of the SDK makes one. */
export interface Key {
  address: string;
  signTransaction(xdr: string, opts?: { networkPassphrase?: string }): Promise<{ signedTxXdr: string }>;
}

export interface Net {
  /** As the wallet calls it. */
  name: string;
  passphrase: string;
}
export const TESTNET: Net = { name: "TESTNET", passphrase: "Test SDF Network ; September 2015" };
export const PUBLIC: Net = { name: "PUBLIC", passphrase: "Public Global Stellar Network ; September 2015" };

/** What the person does with a question of their wallet. */
export type Reply =
  | "approve"
  | "decline"
  /** Closes the wallet's window without choosing. */
  | "close"
  /** Leaves it open: no answer ever comes. */
  | "ignore"
  /** Approves, and the wallet signs something else than it was given (`PlayedWallet.forge`). */
  | "forge";

/** A question that reached the person. */
export interface Asked {
  what: "access" | "sign";
  /** The account the wallet shows with it. */
  account: string;
  /** The account the site asked for by its address, if it named one. */
  wanted?: string;
  reply: Reply;
  xdr?: string;
  at: number;
}

export class PlayedWallet {
  readonly keys: readonly Key[];
  /** The account chosen in the wallet. */
  active: Key;
  network: Net;
  /** It wants its password first, which takes the person `unlocksIn` ms. */
  locked = false;
  unlocksIn = 2_000;
  /** What the person does with the next questions, in order. Once the list is empty they approve. */
  replies: Reply[] = [];
  /** Every question so far. */
  readonly asked: Asked[] = [];
  /** How long the person looks at a question, in ms. */
  thinks = 300;
  /** Runs when a question comes up, before it is answered. */
  onAsk?: (q: Asked) => unknown;
  /** Makes what is signed for "forge" from what was given. */
  forge?: (xdr: string) => string | Promise<string>;
  /** Accounts the site may see, each on one network: Varial and Rabet keep it that way. */
  private readonly known = new Set<string>();

  constructor(keys: readonly [Key, ...Key[]], network: Net = TESTNET) {
    this.keys = keys;
    this.active = keys[0];
    this.network = network;
  }

  /** Choose another account, as the person does in the wallet. */
  choose(address: string): void {
    const key = this.keys.find((k) => k.address === address);
    if (!key) throw new Error(`the played wallet has no ${address}`);
    this.active = key;
  }

  /** The site was let in with the active account on the active network. */
  get knows(): boolean {
    return this.known.has(`${this.network.name}:${this.active.address}`);
  }

  letIn(): void {
    this.known.add(`${this.network.name}:${this.active.address}`);
  }

  forget(): void {
    this.known.clear();
  }

  signatures(): number {
    return this.asked.filter((q) => q.what === "sign").length;
  }

  /** Ask the person. A wallet that is asked for one of its accounts turns to it first. */
  async ask(what: Asked["what"], { xdr, wanted, only }: { xdr?: string; wanted?: string; only?: Reply } = {}): Promise<Reply> {
    const key = this.keys.find((k) => k.address === wanted);
    if (key) this.active = key;
    const reply = only ?? this.replies.shift() ?? "approve";
    const q: Asked = { what, account: this.active.address, reply, at: Date.now(), ...(wanted && { wanted }), ...(xdr && { xdr }) };
    this.asked.push(q);
    await this.onAsk?.(q);
    if (this.locked) {
      await sleep(this.unlocksIn);
      if (reply === "approve" || reply === "forge") this.locked = false;
    }
    await sleep(this.thinks);
    return reply;
  }

  /** The signed transaction, by the active account on the active network, for "approve" and "forge". */
  async sign(xdr: string, reply: Reply, passphrase = this.network.passphrase): Promise<string> {
    if (reply === "forge" && !this.forge) throw new Error("tell the played wallet what to sign instead (forge)");
    const given = reply === "forge" ? await this.forge!(xdr) : xdr;
    return (await this.active.signTransaction(given, { networkPassphrase: passphrase })).signedTxXdr;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The answer to a question nobody answers. The page that waits for it takes it along when it goes. */
const never = () => new Promise<never>(() => undefined);

// ---------- Varial ----------

/** SEP-43's "no", in both forms the extension sends it. */
const VARIAL_NO = { apiError: { code: -4, message: "The user rejected this request." }, error: "The user rejected this request." };

interface VarialRequest {
  type: string;
  messageId: number;
  transactionXdr?: string;
  networkPassphrase?: string;
  accountToSign?: string;
}

async function varialAnswers(w: PlayedWallet, m: VarialRequest): Promise<object> {
  switch (m.type) {
    case "REQUEST_CONNECTION_STATUS":
      return { isConnected: true };
    case "REQUEST_ALLOWED_STATUS":
      return { isAllowed: w.knows };
    case "REQUEST_PUBLIC_KEY":
      return { publicKey: w.knows && !w.locked ? w.active.address : "" };
    case "REQUEST_NETWORK":
    case "REQUEST_NETWORK_DETAILS":
      return { networkDetails: { network: w.network.name, networkName: w.network.name, networkUrl: "", networkPassphrase: w.network.passphrase, sorobanRpcUrl: "" } };
    case "REQUEST_ACCESS": {
      if (w.knows && !w.locked) return { publicKey: w.active.address };
      const reply = await w.ask("access");
      if (reply === "ignore") return never();
      if (reply !== "approve") return VARIAL_NO;
      w.letIn();
      return { publicKey: w.active.address };
    }
    case "SUBMIT_TRANSACTION": {
      // On another network its window has a warning and no way to sign: whatever the person does closes it.
      const elsewhere = m.networkPassphrase !== undefined && m.networkPassphrase !== w.network.passphrase;
      const reply = await w.ask("sign", { xdr: m.transactionXdr, wanted: m.accountToSign, only: elsewhere ? "close" : undefined });
      if (reply === "ignore") return never();
      if (reply !== "approve" && reply !== "forge") return VARIAL_NO;
      return { signedTransaction: await w.sign(m.transactionXdr!, reply), signerAddress: w.active.address };
    }
    default:
      return { apiError: { code: -3, message: `not played: ${m.type}` }, error: `not played: ${m.type}` };
  }
}

/** The Varial extension (formerly Freighter). */
export async function playVarial(ctx: BrowserContext, w: PlayedWallet): Promise<void> {
  await ctx.exposeBinding("playedVarial", (_, m: VarialRequest) => varialAnswers(w, m));
  await ctx.addInitScript(() => {
    window.addEventListener("message", async (event) => {
      const m = event.data;
      if (event.source !== window || m?.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
      const answer = await (window as any).playedVarial(m);
      // "messagedId" is how the extension spells it.
      window.postMessage({ source: "FREIGHTER_EXTERNAL_MSG_RESPONSE", messagedId: m.messageId, ...answer }, location.origin);
    });
  });
}

// ---------- Hana and Rabet ----------

/** The Hana extension. */
export async function playHana(ctx: BrowserContext, w: PlayedWallet): Promise<void> {
  await ctx.exposeBinding("playedHana", async (_, what: "access" | "sign", a?: { xdr: string; accountToSign?: string; networkPassphrase?: string }) => {
    const reply = what === "access" && w.knows ? "approve" : await w.ask(what, { xdr: a?.xdr, wanted: a?.accountToSign });
    if (reply === "ignore") return never();
    if (reply !== "approve" && reply !== "forge") return { error: "User rejected the request" };
    w.letIn();
    return { value: what === "access" ? w.active.address : await w.sign(a!.xdr, reply, a!.networkPassphrase) };
  });
  await ctx.addInitScript(() => {
    const ask = async (...args: unknown[]) => {
      const r = await (window as any).playedHana(...args);
      if (r.error) throw new Error(r.error);
      return r.value;
    };
    (window as any).hanaWallet = { stellar: { getPublicKey: () => ask("access"), signTransaction: (a: unknown) => ask("sign", a) } };
  });
}

/** The Rabet extension. It refuses with `{ error: "user-rejected" }`, and sites it let in are known per account. */
export async function playRabet(ctx: BrowserContext, w: PlayedWallet): Promise<void> {
  await ctx.exposeBinding("playedRabet", async (_, what: "access" | "sign", xdr?: string, network?: string) => {
    if (what === "access" && w.knows && !w.locked) return { publicKey: w.active.address };
    if (what === "sign" && !w.knows) return { error: "not-connected" };
    const reply = await w.ask(what, { xdr });
    if (reply === "ignore") return never();
    if (reply !== "approve" && reply !== "forge") return { error: "user-rejected" };
    if (what === "sign") return { xdr: await w.sign(xdr!, reply, network === "mainnet" ? PUBLIC.passphrase : TESTNET.passphrase) };
    w.letIn();
    return { publicKey: w.active.address };
  });
  await ctx.addInitScript(() => {
    const ask = async (...args: unknown[]) => {
      const r = await (window as any).playedRabet(...args);
      if (r.error) throw { error: r.error };
      return r;
    };
    (window as any).rabet = { connect: () => ask("access"), sign: (xdr: string, network: string) => ask("sign", xdr, network) };
  });
}

// ---------- xBull ----------

/** xBull's extension. It also answers for the window when it is installed. */
export async function playXbullExtension(ctx: BrowserContext, w: PlayedWallet): Promise<void> {
  await ctx.exposeBinding("playedXbullExtension", async (_, what: "access" | "sign", a?: { xdr: string; opts?: { networkPassphrase?: string; address?: string } }) => {
    const reply = what === "access" && w.knows ? "approve" : await w.ask(what, { xdr: a?.xdr, wanted: a?.opts?.address });
    if (reply === "ignore") return never();
    if (reply !== "approve" && reply !== "forge") return { error: { code: -4, message: "The user rejected the request" } };
    w.letIn();
    if (what === "access") return { address: w.active.address };
    return { signedTxXdr: await w.sign(a!.xdr, reply, a!.opts?.networkPassphrase), signerAddress: w.active.address };
  });
  await ctx.addInitScript(() => {
    const ask = (window as any).playedXbullExtension;
    (window as any).xBullSDK = { isConnected: false, getAddress: () => ask("access"), signTransaction: (a: unknown) => ask("sign", a) };
  });
}

interface Nacl {
  box: ((m: Uint8Array, nonce: Uint8Array, theirs: Uint8Array, mine: Uint8Array) => Uint8Array) & {
    open(m: Uint8Array, nonce: Uint8Array, theirs: Uint8Array, mine: Uint8Array): Uint8Array | null;
    keyPair(): { publicKey: Uint8Array; secretKey: Uint8Array };
  };
  randomBytes(n: number): Uint8Array;
}

/** The cryptography xBull's library brings along. `from`: a file of the app that depends on the wallets kit. */
function naclOf(from: string): Nacl {
  let at = from;
  for (const name of ["@creit.tech/stellar-wallets-kit", "@creit.tech/xbull-wallet-connect"]) {
    const found = findPackageJSON(name, at);
    if (!found) throw new Error(`${name} is not installed`);
    at = pathToFileURL(realpathSync(found)).href; // pnpm keeps a package and its dependencies behind a link
  }
  return createRequire(at)("tweetnacl");
}

/** What a page in a wallet's window does: pass on what it is sent, and say what it is told. */
const windowPage = (name: string, script: string) => `<!doctype html><meta charset="utf-8"><title>${name}, played by a test</title>
<body style="font:16px system-ui;padding:24px"><h1>${name}</h1><p>Played by a test.</p><script>${script}</script>`;

/** xBull's web wallet, in the window its library opens. `onTestnet`: the accounts it holds for testnet (it keeps them per network). */
export async function playXbullWindow(ctx: BrowserContext, w: PlayedWallet, { from = import.meta.url, onTestnet = w.keys.map((k) => k.address) } = {}): Promise<void> {
  const nacl = naclOf(from);
  const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
  const bytes = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
  /** The wallet's key for each window, by the public key of the page that opened it. */
  const windows = new Map<string, { publicKey: Uint8Array; secretKey: Uint8Array }>();
  await ctx.exposeBinding("playedXbull", async (_, theirs: string, m: { type: string; session?: string; message?: string; oneTimeCode?: string }) => {
    const mine = windows.get(theirs) ?? nacl.box.keyPair();
    windows.set(theirs, mine);
    const seal = (type: string, what: object) => {
      const nonce = nacl.randomBytes(24);
      const message = nacl.box(new TextEncoder().encode(JSON.stringify(what)), nonce, bytes(theirs), mine.secretKey);
      return { type, message: b64(message), oneTimeCode: b64(nonce), publicKey: b64(mine.publicKey), ...(type !== "XBULL_INITIAL_RESPONSE" && { success: true }) };
    };
    if (m.type === "hello") return seal("XBULL_INITIAL_RESPONSE", { providedSession: m.session, walletSession: b64(nacl.randomBytes(24)) });
    const opened = nacl.box.open(bytes(m.message!), bytes(m.oneTimeCode!), bytes(theirs), mine.secretKey);
    if (!opened) throw new Error("the page sealed its message for somebody else");
    const asked = JSON.parse(new TextDecoder().decode(opened)) as { xdr?: string; publicKey?: string; network?: string };
    const signing = m.type === "XBULL_SIGN";
    // It refuses by itself, without asking, for an account it does not hold on that network.
    if (signing && asked.publicKey && asked.network === TESTNET.passphrase && !onTestnet.includes(asked.publicKey)) return { type: "XBULL_SIGN_RESPONSE", success: false };
    const reply = await w.ask(signing ? "sign" : "access", { xdr: asked.xdr, wanted: asked.publicKey });
    const type = signing ? "XBULL_SIGN_RESPONSE" : "XBULL_CONNECT_RESPONSE";
    if (reply === "ignore") return never();
    if (reply === "close") return "close";
    if (reply === "decline") return { type, success: false };
    return seal(type, signing ? { xdr: await w.sign(asked.xdr!, reply, asked.network) } : { publicKey: w.active.address });
  });
  const page = windowPage(
    "xBull",
    `const q = new URLSearchParams(location.search), mine = q.get("public");
     addEventListener("message", async ({ data }) => {
       if (data?.type !== "XBULL_CONNECT" && data?.type !== "XBULL_SIGN") return;
       const answer = await playedXbull(mine, data);
       if (answer === "close") close(); else opener.postMessage(answer, "*");
     });
     playedXbull(mine, { type: "hello", session: q.get("session") }).then((m) => opener.postMessage(m, "*"));`,
  );
  await ctx.route("https://wallet.xbull.app/**", (r) => r.fulfill({ contentType: "text/html", body: page }));
}

// ---------- Albedo ----------

/** Albedo, in the window its library opens. */
export async function playAlbedo(ctx: BrowserContext, w: PlayedWallet): Promise<void> {
  await ctx.exposeBinding("playedAlbedo", async (_, m: { intent: string; xdr?: string; pubkey?: string; network?: string }) => {
    const signing = m.intent === "tx";
    const reply = await w.ask(signing ? "sign" : "access", { xdr: m.xdr, wanted: m.pubkey });
    if (reply === "ignore") return never();
    if (reply === "close") return "close";
    if (reply === "decline") return { intent: m.intent, error: { code: -4, message: "Action request was rejected by the user." } };
    if (!signing) return { intent: m.intent, pubkey: w.active.address };
    const passphrase = m.network === "public" ? PUBLIC.passphrase : TESTNET.passphrase;
    return { intent: m.intent, pubkey: w.active.address, xdr: m.xdr, signed_envelope_xdr: await w.sign(m.xdr!, reply, passphrase) };
  });
  const page = windowPage(
    "Albedo",
    `addEventListener("message", async ({ data }) => {
       if (!data?.__albedo_intent_version || !data.intent) return;
       const answer = await playedAlbedo(data);
       if (answer === "close") close(); else opener.postMessage({ albedoIntentResult: { __reqid: data.__reqid, ...answer } }, "*");
     });
     setTimeout(() => opener.postMessage({ albedo: { protocol: 3 } }, "*"), 300);`,
  );
  await ctx.route("https://albedo.link/**", (r) => r.fulfill({ contentType: "text/html", body: page }));
}

// ---------- the browser around them ----------

/** A window the page asked for. */
export interface Opened {
  url: string;
  /** Milliseconds since the last click or key press. */
  after: number;
  /** The browser still counted it as the reader's own doing. If not, it is blocked. */
  allowed: boolean;
}

/** How long a click or key press counts, in Chrome and Edge. */
const FRESH_MS = 5_000;

/**
 * Put the browser's pop-up blocker back, which Playwright turns off: a window
 * opens only while a click or key press is fresh, and one window uses it up.
 * `navigator.userActivation` cannot tell here, as every `evaluate` of
 * Playwright counts as a click. `always`: the reader blocks every window.
 * Returns the list of what was asked for.
 */
export async function blockPopups(ctx: BrowserContext, always = false): Promise<Opened[]> {
  const opened: Opened[] = [];
  await ctx.exposeBinding("playedOpen", (_, o: Opened) => void opened.push(o));
  await ctx.addInitScript(
    ({ always, fresh }) => {
      let pressed = -Infinity;
      let used = true;
      const press = (e: Event) => {
        if ((e as KeyboardEvent).key === "Escape") return;
        pressed = performance.now();
        used = false;
      };
      for (const type of ["pointerup", "keydown"]) addEventListener(type, press, true);
      const open = window.open;
      window.open = (...args: Parameters<typeof open>) => {
        const after = Math.round(performance.now() - pressed);
        const allowed = !always && !used && after < fresh;
        used = true;
        void (window as any).playedOpen({ url: String(args[0]), after, allowed });
        return allowed ? open.apply(window, args) : null;
      };
    },
    { always, fresh: FRESH_MS },
  );
  return opened;
}

/** Answer the friendbot's requests with `fund`, and count them: its own limits are no part of a test. */
export async function playFriendbot(ctx: BrowserContext, url: string, fund: (address: string) => Promise<unknown>): Promise<string[]> {
  const funded: string[] = [];
  const { origin } = new URL(url);
  await ctx.route((u) => u.origin === origin, async (r) => {
    const address = new URL(r.request().url()).searchParams.get("addr")!;
    funded.push(address);
    await fund(address);
    await r.fulfill({ json: { successful: true }, headers: { "access-control-allow-origin": "*" } });
  });
  return funded;
}
