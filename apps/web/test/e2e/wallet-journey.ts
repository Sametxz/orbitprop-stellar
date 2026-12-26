// The journey of somebody who brings a wallet, in a real browser. Varial: no
// to connecting, then yes; no to a purchase, then Sprint with XLM, two
// signatures for one click; an order with a stop loss and a take profit, two
// more; the wallet on another network and on another account; one-click
// trading on, an order nobody is asked about, off again. Then an order signed
// in Albedo's window, and one whose window is closed.
//
// No extension is installed: the wallets are played (played-wallets.ts), at
// the border where the real ones answer. Everything on this side of it is the
// page's own, and every transaction lands.
//
// Run, with a built app, and Chrome, or Edge on Windows:
//   node test/e2e/wallet-journey.ts          the local network, after `pnpm deploy:local`
//   node test/e2e/wallet-journey.ts testnet  testnet, with no Docker
// It starts its own server on port 3106. No keeper is needed.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chromium, type BrowserContext, type Locator, type Page } from "playwright-core";
import { Keypair, PropChallenge, Venue, ensureFunded, keypairSigner, type Deployment, type Network, type Signer } from "@ordealprop/sdk";
import { loadDeployment, loadNetwork } from "@ordealprop/sdk/node";
import { PUBLIC, PlayedWallet, TESTNET, blockPopups, playAlbedo, playVarial, type Net } from "./played-wallets.ts";

const t0 = Date.now();
const log = (text: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${text}`);

/** Everything this journey knows of the trading terminal's look. A new look changes it here and nowhere else. */
const desk = (page: Page) => {
  const ticket = page.locator("#t-ticket");
  // Who may trade the account: a dialog opened from the menu under its name, in the top bar.
  const access = page.getByRole("dialog", { name: "Who may trade this account" });
  return {
    size: ticket.locator("#t-size"),
    stopLoss: ticket.getByRole("button", { name: "Put a stop loss on the chart" }),
    takeProfit: ticket.getByRole("button", { name: "Put a take profit on the chart" }),
    twice: ticket.getByText("your wallet asks twice"),
    /** "Buy BTC", or "Buy BTC, 100 USD" once a size is typed. */
    buy: ticket.getByRole("button", { name: /^Buy BTC\b/ }),
    /** What became of the last order is said in the form, under its button. */
    status: ticket,
    long: page.getByRole("row", { name: /^BTC long/ }),
    /** Opens who may trade the account at its one-click trading. */
    access: async () => {
      // The account's button, "Sprint Phase 1 #12", opens the menu.
      await page.getByRole("banner").getByRole("button", { name: / #\d+\b/ }).click();
      await page.getByRole("button", { name: /^One-click trading/ }).click();
      await access.waitFor();
    },
    shut: async () => {
      await access.getByRole("button", { name: "Close", exact: true }).click();
      await access.waitFor({ state: "hidden" });
    },
    turnOn: access.getByRole("button", { name: "Turn on one-click trading" }),
    turnOff: access.getByRole("button", { name: "Turn it off" }),
    /** In the bar at the top: "Connect wallet", or the short address. */
    wallet: page.getByRole("button", { name: /^(Connect wallet|G[A-Z2-7]{3}…[A-Z2-7]{4})$/ }),
    /** No order is being sent. */
    sent: () => page.waitForFunction(() => !document.querySelector('#t-ticket button[aria-busy="true"]')),
    /** Another request is taken: none is on its way, and the button can be pressed. */
    ready: async (button: Locator) => {
      await page.locator(".term:not([data-locked])").waitFor();
      await button.and(page.locator(":not([aria-disabled])")).waitFor();
    },
  };
};

export interface Stage {
  site: string;
  network: Network;
  deployment: Deployment;
  /** Two accounts of one wallet. The first has test XLM, and buys. */
  keys: [Signer, Signer];
}

export async function walletJourney(ctx: BrowserContext, { site, network, deployment, keys }: Stage): Promise<void> {
  const net: Net = network.networkPassphrase === TESTNET.passphrase ? TESTNET : { name: network.name.toUpperCase(), passphrase: network.networkPassphrase };
  const [own, other] = keys;
  const varial = new PlayedWallet([{ address: own.address, signTransaction: signs(own) }, { address: other.address, signTransaction: signs(other) }], net);
  await playVarial(ctx, varial);
  // What was asked of the person since the last look.
  let seen = 0;
  const asked = () => {
    const now = varial.asked.slice(seen).map((q) => q.what);
    seen = varial.asked.length;
    return now;
  };

  const page = await ctx.newPage();
  page.setDefaultTimeout(60_000);
  const faults: string[] = [];
  page.on("pageerror", (e) => faults.push(e.message));
  // A blocked script or request shows up only here.
  page.on("console", (m) => /content security policy/i.test(m.text()) && faults.push(m.text()));
  const dialog = page.getByRole("dialog");
  const d = desk(page);

  // ---------- connecting ----------
  await page.goto(`${site}/checkout/sprint`);
  await page.getByRole("button", { name: "Connect a wallet" }).click();
  varial.replies = ["decline"];
  await dialog.getByRole("button", { name: /^Varial/ }).click();
  await dialog.getByText(/^You declined in Varial/).waitFor();
  varial.network = PUBLIC;
  await dialog.getByRole("button", { name: /^Varial/ }).click();
  await dialog.getByText(/^Varial is on PUBLIC\. Switch it to/).waitFor();
  varial.network = net;
  varial.locked = true;
  await dialog.getByRole("button", { name: /^Varial/ }).click();
  await dialog.waitFor({ state: "hidden" });
  await d.wallet.getByText(own.address.slice(0, 4)).waitFor();
  asked();
  await page.reload();
  await d.wallet.getByText(own.address.slice(0, 4)).waitFor();
  assert.deepEqual(asked(), [], "a wallet that was connected is not asked again");
  log("connected Varial after a no, another network and a lock");

  // ---------- buying ----------
  await page.getByRole("checkbox").check();
  const buy = page.getByRole("button", { name: /^Swap about .* XLM and buy$/ });
  const says = page.locator('.steps [aria-live="assertive"]');
  await buy.waitFor();
  varial.replies = ["decline"];
  await buy.click();
  await says.getByText("You declined in Varial. Nothing was sent.").waitFor();
  assert.deepEqual(asked(), ["sign"]);
  // Loaded again as soon as the purchase is handed to the network: the page says what became of it, and sells nothing meanwhile.
  let handed = 0;
  const bought = page.waitForResponse((r) => !!r.request().postData()?.includes('"sendTransaction"') && ++handed === 2);
  await buy.dblclick();
  await bought;
  await page.reload();
  await page.getByRole("link", { name: "Open the trading account" }).click();
  await page.waitForURL("**/account/*");
  assert.deepEqual(asked(), ["sign", "sign"], "the swap and the purchase, once each, also for two clicks");
  const id = BigInt(new URL(page.url()).pathname.split("/").pop()!);
  const program = new PropChallenge(network, deployment.contracts.prop_challenge.id);
  const { trader, account } = await program.challenge(id);
  assert.equal(trader, own.address);
  log(`bought Sprint with XLM: /account/${id}`);

  // ---------- an order with both exits ----------
  await d.size.fill("100");
  await d.stopLoss.click();
  await d.takeProfit.click();
  await d.twice.waitFor();
  await d.buy.click();
  await d.status.getByText("Confirm it in your wallet…").waitFor();
  await d.long.waitFor();
  await d.sent();
  const venue = new Venue(network, deployment.contracts.venue.id);
  await until("the exits are on chain", async () => (await venue.view(account)).state.orders.some((o) => o.req.tag === "Brackets" && !!o.req.values[0].stop_loss && !!o.req.values[0].take_profit));
  assert.deepEqual(asked(), ["sign", "sign"], "the order and its exits");
  log("an order with a stop loss and a take profit took two signatures");

  // ---------- what goes wrong ----------
  varial.network = PUBLIC;
  await d.size.fill("100");
  await d.ready(d.buy);
  await d.buy.click();
  await d.status.getByText(/You declined in Varial|Varial is on PUBLIC/).waitFor();
  varial.network = net;
  asked();
  log("on another network nothing was sent");

  // ---------- one-click trading ----------
  await d.access();
  await d.ready(d.turnOn);
  await d.turnOn.click();
  await d.turnOff.waitFor();
  assert.deepEqual(asked(), ["sign"], "one signature turns it on");
  await d.shut();
  await d.size.fill("100");
  await d.ready(d.buy);
  await d.buy.click();
  await d.status.getByText(/Filled at [\d,.]+/).waitFor();
  assert.deepEqual(asked(), [], "nobody was asked about this order");
  await page.reload();
  await d.access();
  await d.turnOff.click();
  await d.turnOn.waitFor();
  assert.deepEqual(asked(), ["sign"]);
  assert.ok(await page.evaluate(() => Object.keys(localStorage).every((k) => !k.startsWith("ordeal:session:"))), "its key is gone from the browser");
  await d.shut();
  log("one-click trading went on, sent an order without a question, and went off");

  // ---------- a wallet with a window of its own ----------
  const windows = await blockPopups(ctx);
  const albedo = new PlayedWallet([{ address: own.address, signTransaction: signs(own) }], net);
  await playAlbedo(ctx, albedo);
  if (net === TESTNET) {
    await page.reload(); // with the pop-up blocker
    await d.wallet.click();
    await dialog.getByRole("button", { name: "Disconnect" }).click();
    await d.wallet.click();
    await dialog.getByRole("button", { name: /^Albedo/ }).click();
    await dialog.waitFor({ state: "hidden" });
    await d.size.fill("100");
    albedo.replies = ["close"];
    await d.buy.click();
    await d.status.getByText("You declined in Albedo. Nothing was sent.").waitFor();
    await d.ready(d.buy);
    await d.buy.click();
    await d.status.getByText(/Filled at [\d,.]+/).waitFor();
    assert.equal(albedo.signatures(), 2);
    assert.ok(windows.every((o) => o.allowed), `every window opened while the click was fresh: ${JSON.stringify(windows)}`);
    log("an order was signed in Albedo's window, and one was not");
  }

  assert.deepEqual(faults, [], "errors thrown on the pages");
  log("wallet e2e passed");
}

const signs = (s: Signer) => async (xdr: string, opts?: { networkPassphrase?: string }) => {
  const r = await s.signTransaction(xdr, opts);
  return { signedTxXdr: r.signedTxXdr };
};

async function until(what: string, ok: () => Promise<boolean>) {
  for (let i = 0; i < 30; i++) {
    if (await ok().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`not within half a minute: ${what}`);
}

async function main() {
  const name = process.argv[2] ?? "local";
  const port = 3106;
  const site = `http://localhost:${port}`;
  const network = loadNetwork(name);
  const deployment = loadDeployment(network);
  const keys = [Keypair.random(), Keypair.random()].map((k) => keypairSigner(k, network.networkPassphrase)) as [Signer, Signer];
  await ensureFunded(network, keys[0].address);
  const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
  const server = spawn(process.execPath, [next, "start", "--port", String(port)], {
    cwd: new URL("../../", import.meta.url),
    env: { ...process.env, ORDEAL_NETWORK: name },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const browser = await chromium.launch({ channel: process.env.ORDEAL_E2E_BROWSER ?? (process.platform === "win32" ? "msedge" : "chrome") });
  try {
    await until("the web server answers", async () => (await fetch(`${site}/plans`)).ok);
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await walletJourney(ctx, { site, network, deployment, keys });
  } finally {
    await browser.close();
    server.kill();
  }
}

if (import.meta.main) await main();
