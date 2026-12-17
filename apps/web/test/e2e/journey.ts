// The main journey in a real browser: connect a guest key, buy Sprint with
// XLM, check that the desk fits one screen, open a position and see it fill
// within 20 seconds, close it and see at once that it is under way, find the
// trade in the history, replay the account on /verify. Cancel a limit order
// that waits, and close two positions with one button. Then pass phase 1 and
// go on with phase 2's new account. It knows what to buy because the demo
// series is public (see scripts/showcase.mjs). ORBIT_E2E_FULL=1 also passes
// phase 2 and claims a payout (about 10 minutes more).
//
// Run, with a built app, and Chrome, or Edge on Windows (ORBIT_E2E_BROWSER
// picks another channel):
//   pnpm --filter @orbitprop/web e2e          the local network, after `pnpm deploy:local`
//   pnpm --filter @orbitprop/web e2e:testnet  testnet, with no Docker
// It starts its own server on port 3105. No keeper is needed.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chromium, type Page } from "playwright-core";
import { PropChallenge, Stage, Venue, replacedPrograms, rpcServer } from "@orbitprop/sdk";
import { loadDeployment, loadNetwork } from "@orbitprop/sdk/node";
import { ASSETS, RESOLUTION, pingPong, syntheticSeries } from "../../../../scripts/lib/series.mjs";
import { bestWindow } from "../../../../scripts/lib/windows.mjs";

const NETWORK = process.argv[2] ?? "local";
const PORT = 3105;
const SITE = `http://localhost:${PORT}`;
const app = new URL("../../", import.meta.url);
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const channel = process.env.ORBIT_E2E_BROWSER ?? (process.platform === "win32" ? "msedge" : "chrome");

const t0 = Date.now();
const log = (text: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${text}`);

const server = spawn(process.execPath, [next, "start", "--port", String(PORT)], {
  cwd: app,
  env: { ...process.env, ORBIT_NETWORK: NETWORK },
  stdio: ["ignore", "ignore", "inherit"],
});

async function ready() {
  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) throw new Error(`the web server stopped with code ${server.exitCode}`);
    const ok = await fetch(`${SITE}/plans`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await sleep(1_000);
  }
  throw new Error("the web server did not answer within a minute");
}

const network = loadNetwork(NETWORK);
const deployment = loadDeployment(network);
const program = new PropChallenge(network, deployment.contracts.prop_challenge.id);
const venue = new Venue(network, deployment.contracts.venue.id);
const rpc = rpcServer(network);
const seriesStart = deployment.contracts.demo_oracle!.t0!;
const series = Object.fromEntries(["BTC", "ETH"].map((s) => [s, syntheticSeries(...ASSETS[s]!).map(Number)]));
const SIZE = 4_800;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chainTime = async () => Number((await rpc.getLatestLedger()).closeTime);
/** Wait until the last tick before tick `k`. */
async function beforeTick(k: number) {
  while ((await chainTime()) < seriesStart + (k - 1) * RESOLUTION) await sleep(500);
}

/** Wait until a transaction has written an account's last fills: the keeper's, or the page's own where none runs. */
async function written(account: bigint) {
  for (let i = 0; i < 80; i++) {
    const s = await venue.state(account);
    if (s.positions.length + s.orders.length === 0) return;
    await sleep(2_000);
  }
  throw new Error(`nothing wrote the last fills of account ${account}`);
}

/** Trade on the page until the challenge's account is at `target`. */
async function tradeTo(page: Page, challenge: bigint, target: number) {
  for (let i = 0; i < 6; i++) {
    const { account } = await program.challenge(challenge);
    const s = await venue.summary(account);
    const balance = Number(s.balance) / 1e7;
    if (balance >= target && s.positions + s.orders === 0) return;
    const w = bestWindow({
      from: Math.floor(((await chainTime()) - seriesStart) / RESOLUTION) + 2,
      balance,
      floor: Math.max(Number(s.floor) / 1e7, (Number(s.sod) / 1e7) * 0.97),
      want: target - balance,
      notional: SIZE,
      fee: 0.00045,
      markets: [{ symbol: "BTC" }, { symbol: "ETH" }],
      priceAt: (symbol, k) => series[symbol]![pingPong(k)]!,
    });
    assert.ok(w, "the series offers a trade");
    const { symbol } = w.market;
    await page.getByRole("radio", { name: symbol, exact: true }).check();
    await page.getByRole("radio", { name: w.side === "long" ? "Long" : "Short", exact: true }).check();
    await page.getByLabel("Size, USD").fill(String(SIZE));
    await beforeTick(w.entry);
    await page.getByRole("button", { name: `${w.side === "long" ? "Buy" : "Sell"} ${symbol}`, exact: true }).click();
    await page.getByRole("radio", { name: /^Positions/ }).check();
    const close = page.getByRole("button", { name: "Close", exact: true });
    await close.waitFor();
    await beforeTick(w.exit);
    await close.click();
    await page.getByText("No open position").waitFor();
    log(`${w.side} ${symbol} for ${(w.exit - w.entry) * RESOLUTION} s`);
  }
  throw new Error(`the balance did not reach ${target}`);
}

/** Press the button that opens the next stage's account, and check the page and the chain agree on it. */
async function moveOn(page: Page, challenge: bigint, button: string, stage: Stage, title: string) {
  const before = await program.challenge(challenge);
  await page.getByRole("button", { name: button, exact: true }).click();
  await page.locator(".desk-head").getByText(title, { exact: true }).waitFor();
  const after = await program.challenge(challenge);
  assert.equal(after.stage, stage);
  assert.notEqual(after.account, before.account);
  const now = await venue.summary(after.account);
  assert.equal(now.balance, 1_000n * 10_000_000n, "the new account is back at the start");
  await page.locator(".strip .cell", { hasText: "Balance" }).getByText("1,000", { exact: true }).waitFor();
  await page.locator(`a[href="/verify?account=${after.account}"]`).waitFor();
  await page.locator(`a[href="/verify?account=${before.account}"]`).waitFor();
  log(`${title.toLowerCase()} runs on a new account, ${after.account}`);
}

/** Candles of every length, and a stop loss put on the chart and dragged there. */
async function chart(page: Page) {
  const box = page.locator(".price-chart");
  await page.locator(".legend").getByText("BTC 1m").waitFor();
  for (const frame of ["30s", "5m", "15m", "1m"]) {
    await page.getByRole("radio", { name: frame, exact: true }).check();
    await page.locator(".legend").getByText(`BTC ${frame}`).waitFor();
  }
  await page.getByRole("radio", { name: "Line", exact: true }).check();
  await page.getByRole("checkbox", { name: "EMA" }).check();
  await page.locator(".legend").getByText("EMA 20").waitFor();
  await page.getByRole("radio", { name: "Candles", exact: true }).check();

  await page.getByRole("button", { name: "Place a stop loss on the chart" }).click();
  const field = page.locator(".ticket").getByLabel("Stop loss", { exact: true });
  const placed = Number(await field.inputValue());
  await page.waitForTimeout(500);
  // The pointer turns into a handle on the line.
  const { x, y, height } = (await box.boundingBox())!;
  let line: number | undefined;
  for (let at = 20; at < height - 40 && line === undefined; at += 4) {
    await page.mouse.move(x + 150, y + at);
    if (await box.evaluate((e) => e.classList.contains("grab"))) line = y + at;
  }
  assert.ok(line, "the stop loss has a line on the chart");
  await page.mouse.down();
  await page.mouse.move(x + 150, line - 40, { steps: 5 });
  await page.mouse.up();
  const moved = Number(await field.inputValue());
  assert.ok(moved > placed, `dragging it up raises the stop loss: ${placed} to ${moved}`);
  await field.fill("");
  log("the chart shows every candle length, and its stop loss line can be dragged");
}

/** The chart, the order form and the positions on one screen, the messages off the chart, the contracts on the page. */
async function layout(page: Page) {
  const size = page.viewportSize()!;
  const box = async (selector: string) => (await page.locator(selector).first().boundingBox())!;
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator(".legend").waitFor();
  for (const part of [".strip", ".price-chart", ".ticket button[type=submit]", ".books"]) {
    const b = await box(part);
    assert.ok(b.y >= 0 && b.y + b.height <= size.height + 1, `${part} is on the first screen: ${b.y} + ${b.height} of ${size.height}`);
  }
  await page.getByRole("heading", { name: /^Contracts on/ }).waitFor();
  await page.locator(".desk-head").getByRole("link", { name: "Contracts" }).click();
  await page.waitForFunction(() => scrollY > 0);
  await page.evaluate(() => window.scrollTo(0, 0));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("radio", { name: "Trade", exact: true }).check();
  const buy = await box(".ticket button[type=submit]");
  assert.ok(buy.y + buy.height <= 844, "on a phone the order button is in view without scrolling");
  const wide = await page.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth ? [] : [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth).map((e) => `${e.tagName}.${e.className}`),
  );
  assert.deepEqual(wide, [], "nothing is wider than a phone");
  await page.getByRole("radio", { name: "Chart", exact: true }).check();
  await page.locator(".price-chart").waitFor();
  assert.equal(await page.locator(".ticket").isVisible(), false);
  await page.setViewportSize(size);
  log("the desk fits one screen, and a phone shows one part of it at a time");
}

/** A limit order far from the market rests, and goes when it is cancelled. */
async function rest(page: Page) {
  await page.getByRole("radio", { name: "Limit", exact: true }).check();
  await page.getByLabel("Limit price", { exact: true }).fill("1000");
  await page.getByLabel("Size, USD").fill("100");
  await page.getByRole("button", { name: "Buy BTC at limit", exact: true }).click();
  await page.locator(".ticket .status").getByText("Placed. It waits for its price.").waitFor();
  await page.getByRole("radio", { name: /^Orders/ }).check();
  await page.getByRole("button", { name: /^Cancel order/ }).click();
  await page.locator(".toasts").getByText(/Cancelled\./).waitFor();
  await page.getByText("No waiting order").waitFor();
  await page.getByRole("radio", { name: "Market", exact: true }).check();
  log("a limit order waited, and was cancelled");
}

/** With a position open, an order typed next to it brings the price at which the challenge ends nearer. */
async function together(page: Page) {
  const shown = page.locator(".estimate div", { hasText: "Max loss hit at" }).locator("dd");
  const now = async () => Number((await shown.innerText()).split(/\s/)[0]!.replaceAll(",", ""));
  const alone = await now();
  await page.getByLabel("Size, USD").fill("3000");
  const both = await now();
  await page.getByLabel("Size, USD").fill("");
  // 20 of 1,000 may be lost: 2 % of the price on the long held alone, 0.5 % on both.
  assert.ok(both > alone * 1.01, `the challenge ends at ${both} with the new order, and at ${alone} without`);
  log(`3,000 more would bring the end from ${alone} to ${both}`);
}

/** Two positions, closed with one button. */
async function closeAll(page: Page) {
  await page.getByRole("radio", { name: /^Positions/ }).check();
  for (const symbol of ["BTC", "ETH"]) {
    await page.getByRole("radio", { name: symbol, exact: true }).check();
    await page.getByLabel("Size, USD").fill("100");
    await page.getByRole("button", { name: `Buy ${symbol}`, exact: true }).click();
    await page.getByRole("row", { name: new RegExp(`^${symbol} long`) }).waitFor();
  }
  await page.getByRole("button", { name: "Close all 2" }).click();
  // It goes on while the reader looks at something else.
  await page.getByRole("radio", { name: /^Orders/ }).check();
  await page.getByRole("radio", { name: /^Positions/ }).check();
  await page.getByText("No open position").waitFor();
  log("one button closed two positions");
}

/** Contracts that were replaced are listed, and the record of somebody who bought there says so. */
async function replaced(page: Page) {
  const programs = replacedPrograms(deployment);
  if (programs.length === 0) return log("no contracts were replaced here");
  const first = await Promise.all(programs.map((id) => new PropChallenge(network, id).challenge(1n).catch(() => undefined)));
  const trader = first.find((c) => c)?.trader;
  assert.ok(trader, "a replaced program sold challenge 1");
  await page.goto(`${SITE}/trader/${trader}`);
  await page.getByText("on contracts that newer ones have replaced").waitFor();
  await page.goto(`${SITE}/transparency`);
  await page.getByRole("heading", { name: "Contracts before these." }).waitFor();
  log("the public record and /transparency name the contracts that were replaced");
}

async function journey() {
  const browser = await chromium.launch({ channel });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(60_000);
    const faults: string[] = [];
    page.on("pageerror", (e) => faults.push(e.message));
    // A blocked script or request shows up only here.
    page.on("console", (m) => /content security policy/i.test(m.text()) && faults.push(m.text()));

    await page.goto(`${SITE}/plans`);
    await page.locator('a[href="/checkout/sprint"]').first().click();
    await page.waitForURL("**/checkout/sprint");
    await page.getByRole("button", { name: "Connect a wallet" }).click();
    await page.getByRole("dialog").getByRole("button", { name: /Guest key/ }).click();
    await page.getByRole("checkbox").check();
    const buy = page.getByRole("button", { name: /^Swap about .* XLM and buy$/ });
    await buy.waitFor();
    log("connected a guest key with test XLM");
    await buy.click();
    await page.getByRole("link", { name: "Open the trading account" }).click();
    await page.waitForURL("**/account/*");
    const account = new URL(page.url()).pathname;
    log(`bought Sprint with XLM: ${account}`);

    const toasts = page.locator(".toasts");
    await layout(page);
    await chart(page);
    await page.getByLabel("Size, USD").fill("1000");
    const status = page.locator(".ticket .status");
    // With the keyboard, which must stay on the button while it cannot be pressed again.
    await page.getByRole("button", { name: "Buy BTC", exact: true }).press("Enter");
    const placed = Date.now();
    await status.getByText("Submitting…").waitFor({ timeout: 1_000 });
    assert.ok(await page.evaluate(() => document.activeElement?.matches(".ticket [type=submit][aria-disabled]")), "the order button keeps the focus");
    // A fill can be there as soon as the order has landed.
    await status.getByText(/Waiting for the \d\d:\d\d:\d\d price|Filled at/).waitFor({ timeout: 20_000 });
    const toast = (await toasts.locator(".toast").first().boundingBox())!;
    const top = (await page.locator(".market").boundingBox())!.y;
    assert.ok(toast.y + toast.height <= top, "the message does not cover the chart");
    await status.getByText(/Filled at [\d,.]+/).waitFor({ timeout: 20_000 });
    const took = (Date.now() - placed) / 1000;
    assert.ok(took < 20, `the order filled ${took} s after the click`);
    const close = page.getByRole("button", { name: "Close", exact: true });
    await close.waitFor({ timeout: 1_000 });
    log(`a market order opened a BTC long ${took.toFixed(1)} s after the click`);
    await together(page);

    await page.getByRole("button", { name: "Set exits", exact: true }).click();
    await page.getByRole("button", { name: "Place a stop loss on the chart" }).last().click();
    const exit = page.locator(".brackets").getByLabel("Stop loss", { exact: true });
    assert.ok(Number(await exit.inputValue()) > 0);
    await exit.fill("1"); // far away: it must not close the position here
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("cell", { name: "1.000", exact: true }).waitFor({ timeout: 30_000 });
    log("the position has a stop loss");

    await close.click();
    const closing = Date.now();
    const pending = page.locator(".acts button[aria-busy=true]");
    await pending.waitFor({ timeout: 500 });
    assert.ok(await pending.isDisabled(), "the button cannot be pressed twice");
    await page.getByText("No open position").waitFor({ timeout: 30_000 });
    log(`the position closed ${((Date.now() - closing) / 1000).toFixed(1)} s after the click, and showed at once that it would`);

    await page.getByRole("radio", { name: "History" }).check();
    const trade = page.getByRole("row", { name: /BTC long/ });
    await trade.waitFor({ timeout: 10_000 });
    // No keeper runs on the local network, so nothing has written the fill yet.
    if (NETWORK === "local") await trade.getByText("being written on chain").waitFor({ timeout: 1_000 });
    log("the trade is in the history, whether or not it is written on chain yet");
    await page.getByRole("radio", { name: "Equity" }).check();
    await page.getByRole("img", { name: /^Equity from/ }).waitFor();
    log("the equity curve is drawn");
    await toasts.locator(".toast").first().waitFor({ state: "detached", timeout: 15_000 });

    await page.getByRole("button", { name: "Let an AI agent trade this account" }).click();
    await page.getByRole("button", { name: "Make a new key for it" }).click();
    await page.getByRole("button", { name: "Give it access" }).click();
    await page.getByRole("button", { name: "I have saved its key" }).click();
    await page.getByRole("button", { name: "Remove its access" }).click();
    await toasts.getByText("Only you can trade this account now.").waitFor();
    await page.getByRole("button", { name: "Let an AI agent trade this account" }).waitFor();
    log("an agent's key got access and lost it again");
    const id = BigInt(account.split("/").pop()!);
    await written((await program.challenge(id)).account);
    log("the fills are written on chain");

    // The link brings the account's number, and the page replays it at once.
    await page.getByRole("link", { name: "Verify this account yourself" }).click();
    await page.getByText(/^Account \d+ follows the rules in all 2 fills\.$/).waitFor();
    await page.getByText("At no price was its equity below a loss limit, and it is still open.").waitFor();
    log("the replay on /verify agrees with both fills and the loss limits");

    await page.goto(`${SITE}${account}`);
    await rest(page);
    await closeAll(page);
    await tradeTo(page, id, 1_005);
    await moveOn(page, id, "Go to phase 2", Stage.Phase2, "Phase 2");
    if (process.env.ORBIT_E2E_FULL) {
      await tradeTo(page, id, 1_010);
      await moveOn(page, id, "Open the funded account", Stage.Funded, "Funded");
      await tradeTo(page, id, 1_020);
      const claim = page.getByRole("button", { name: /^Claim/ });
      await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => /^Claim/.test(b.textContent ?? "") && !b.ariaDisabled), undefined, {
        timeout: 400_000,
      });
      await claim.click();
      await page.getByText("paid so far").waitFor();
      while ((await program.challenge(id)).paid === 0n) await sleep(1_000);
      assert.equal((await program.challenge(id)).paid, 8n * 10_000_000n, "the maximum reward is paid");
      const { prop_challenge, venue: other } = deployment.contracts;
      await page.goto(`${SITE}/certificate/${id}?on=${prop_challenge.id}`);
      await page.getByRole("heading", { name: "Funded." }).waitFor();
      assert.equal((await page.goto(`${SITE}/certificate/${id}?on=${other.id}`))?.status(), 404, "a certificate of another contract is not this one");
      log("the payout is claimed, and the certificate shows it");
    }

    await replaced(page);
    await page.goto(SITE);
    await page.getByRole("heading", { level: 1 }).waitFor();
    assert.equal((await page.goto(`${SITE}/no-such-page`))?.status(), 404);
    await page.goto(`${SITE}/dashboard`);
    await page.locator(`a[href="${account}"]`).first().waitFor(); // the guest key is remembered
    assert.deepEqual(faults, [], "errors thrown on the pages");
    log("web e2e passed");
  } finally {
    await browser.close();
  }
}

try {
  await ready();
  await journey();
} finally {
  server.kill();
}
