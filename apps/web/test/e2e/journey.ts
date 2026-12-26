// The main journey in a real browser: connect a guest key, buy Sprint with
// XLM, check that the trading terminal fits one screen, open a position and
// see it fill within 20 seconds, close it and see at once that it is under
// way, find the trade among the closed ones, replay the account on /verify.
// Cancel a limit order that waits, and close two positions with one button.
// Then pass phase 1 and go on with phase 2's new account. It knows what to buy
// because the demo series is public (see scripts/showcase.mjs).
// ORDEAL_E2E_FULL=1 also passes phase 2 and claims a payout (about 10 minutes
// more).
//
// Run, with a built app, and Chrome, or Edge on Windows (ORDEAL_E2E_BROWSER
// picks another channel):
//   pnpm --filter @ordealprop/web e2e          the local network, after `pnpm deploy:local`
//   pnpm --filter @ordealprop/web e2e:testnet  testnet, with no Docker
// It starts its own server on port 3105. No keeper is needed.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chromium, type Locator, type Page } from "playwright-core";
import { PropChallenge, Stage, Venue, replacedPrograms, rpcServer } from "@ordealprop/sdk";
import { loadDeployment, loadNetwork } from "@ordealprop/sdk/node";
import { ASSETS, RESOLUTION, pingPong, syntheticSeries } from "../../../../scripts/lib/series.mjs";
import { bestWindow } from "../../../../scripts/lib/windows.mjs";

const NETWORK = process.argv[2] ?? "local";
const PORT = 3105;
const SITE = `http://localhost:${PORT}`;
const app = new URL("../../", import.meta.url);
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const channel = process.env.ORDEAL_E2E_BROWSER ?? (process.platform === "win32" ? "msedge" : "chrome");

const t0 = Date.now();
const log = (text: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${text}`);

const server = spawn(process.execPath, [next, "start", "--port", String(PORT)], {
  cwd: app,
  env: { ...process.env, ORDEAL_NETWORK: NETWORK },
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

// ---------- the trading terminal, as its reader finds its parts

/** The order form. */
const form = (page: Page) => page.locator("#t-ticket");
/** The order form's button, "Buy BTC"; it says the size once one is typed: "Buy BTC, 1,000 USD". */
const orderButton = (page: Page, what: string) => form(page).getByRole("button", { name: new RegExp(`^${what}\\b`) });
/** The size, in USD. */
const sizeField = (page: Page) => form(page).locator("#t-size");
const pickSide = (page: Page, name: "Long" | "Short") => form(page).getByRole("group", { name: "Direction" }).getByRole("button", { name, exact: true }).click();
const pickKind = (page: Page, name: "Market" | "Limit") => form(page).getByRole("group", { name: "Order type" }).getByRole("button", { name, exact: true }).click();
/** Shows a market on the chart, and puts it in the order form. */
const pickMarket = (page: Page, symbol: string) =>
  page
    .getByRole("region", { name: "Markets" })
    .getByRole("button", { name: new RegExp(`^${symbol}\\b`) })
    .click();
const chartPanel = (page: Page) => page.getByRole("region", { name: "Chart" });
/** The tables under the chart. */
const tables = (page: Page) => page.getByRole("region", { name: "Positions, orders and records" });
/** A table under the chart: Positions, Orders, Trades, Log or Equity. Its tab also says how many rows it has. */
const openTable = (page: Page, name: string) =>
  tables(page)
    .getByRole("tab", { name: new RegExp(`^${name}`) })
    .click();
/** The positions table without a row: "No position yet." until something was ordered, then "No open position.". */
const flat = (page: Page) => tables(page).getByText(/^No (open position|position yet)\.$/);
/** A figure of the top bar, by its name. */
const figure = (page: Page, name: string) =>
  page
    .getByRole("banner")
    .locator("dl > div")
    .filter({ has: page.getByRole("term").filter({ hasText: new RegExp(`^${name}$`) }) })
    .getByRole("definition");
/** The account's button in the top bar, "Sprint Phase 1 #12", which opens its menu. */
const accountButton = (page: Page, challenge: bigint, stage = "") =>
  page.getByRole("banner").getByRole("button", { name: new RegExp(`${stage ? `\\b${stage} ` : ""}#${challenge}\\b`) });
/** What is under way or just ended, at the bottom right: one message at a time, each with a Dismiss button. */
const messages = (page: Page) => page.getByRole("region", { name: "Messages" });

type Box = { x: number; y: number; width: number; height: number };
/** Two boxes on the screen do not overlap. */
const apart = (a: Box, b: Box) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;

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
    await pickMarket(page, symbol);
    await pickSide(page, w.side === "long" ? "Long" : "Short");
    await sizeField(page).fill(String(SIZE));
    await beforeTick(w.entry);
    await orderButton(page, `${w.side === "long" ? "Buy" : "Sell"} ${symbol}`).click();
    await openTable(page, "Positions");
    const close = page.getByRole("button", { name: `Close ${symbol} ${w.side}`, exact: true });
    await close.waitFor();
    await beforeTick(w.exit);
    await close.click();
    await flat(page).waitFor();
    log(`${w.side} ${symbol} for ${(w.exit - w.entry) * RESOLUTION} s`);
  }
  throw new Error(`the balance did not reach ${target}`);
}

/** Press the button that opens the next stage's account, and check the page and the chain agree on it. */
async function moveOn(page: Page, challenge: bigint, button: string, stage: Stage, title: string) {
  const before = await program.challenge(challenge);
  await page.getByRole("button", { name: button, exact: true }).click();
  await accountButton(page, challenge, title).waitFor();
  const after = await program.challenge(challenge);
  assert.equal(after.stage, stage);
  assert.notEqual(after.account, before.account);
  const now = await venue.summary(after.account);
  assert.equal(now.balance, 1_000n * 10_000_000n, "the new account is back at the start");
  await figure(page, "Balance").filter({ hasText: /^1,000\.00$/ }).waitFor();
  // Under the terminal: the new account to verify, and the one the stage before ran on.
  const verify = (account: bigint) => page.locator(`[href="/verify?account=${account}"]`);
  await page.getByRole("link", { name: "Verify this account yourself" }).and(verify(after.account)).waitFor();
  await page.getByRole("link", { name: /^the one .* ran on$/ }).and(verify(before.account)).waitFor();
  log(`${title.toLowerCase()} runs on a new account, ${after.account}`);
}

/** Candles of every length, and a stop loss put on the chart and dragged there. */
async function chart(page: Page) {
  const panel = chartPanel(page);
  // The chart says what it draws: "BTC price in 1m candles, last 101,372.35".
  const drawn = (frame: string) => panel.getByRole("img", { name: new RegExp(`^BTC price in ${frame} candles`) });
  await drawn("1m").waitFor();
  for (const frame of ["30s", "5m", "15m", "1m"]) {
    await panel.getByRole("group", { name: "Candle length" }).getByRole("button", { name: frame, exact: true }).click();
    await drawn(frame).waitFor();
  }
  await panel.getByRole("button", { name: "Line", exact: true }).click();
  await panel.getByRole("button", { name: /^Indicators/ }).click();
  // A study is a button that stays pressed while it is drawn.
  const averages = page.getByRole("button", { name: /^Averages, 20 and 50 candles/ });
  await averages.click();
  assert.equal(await averages.getAttribute("aria-pressed"), "true", "the averages are on");
  await panel.getByText("Average 20").waitFor();
  await page.keyboard.press("Escape");
  await panel.getByRole("button", { name: "Candles", exact: true }).click();

  await form(page).getByRole("button", { name: "Put a stop loss on the chart" }).click();
  const field = form(page).locator("#t-sl");
  const placed = Number(await field.inputValue());
  // Its line ends in a tag at the price axis, and the pointer turns into a handle on the tag.
  const tag = panel.getByRole("slider", { name: /^New stop loss/ });
  await tag.hover();
  assert.equal(await tag.evaluate((e) => getComputedStyle(e).cursor), "ns-resize", "the stop loss has a line on the chart, with a handle");
  const { x, y, width, height } = (await tag.boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2, y + height / 2 - 40, { steps: 5 });
  await page.mouse.up();
  const moved = Number(await field.inputValue());
  assert.ok(moved > placed, `dragging it up raises the stop loss: ${placed} to ${moved}`);
  await field.fill("");
  log("the chart shows every candle length, and its stop loss line can be dragged");
}

/** The chart, the order form and the positions on one screen, the messages off the chart, the contracts on the page. */
async function layout(page: Page) {
  const size = page.viewportSize()!;
  const box = async (part: Locator) => (await part.boundingBox())!;
  const price = chartPanel(page).getByRole("img", { name: /^BTC price in / });
  const button = form(page).getByRole("button", { name: /^(Buy|Sell) / });
  await page.evaluate(() => window.scrollTo(0, 0));
  await price.waitFor();
  const parts: Array<[string, Locator]> = [
    ["the top bar with the account's figures", page.getByRole("banner")],
    ["the chart", chartPanel(page)],
    ["the order button", button],
    ["the tables", tables(page)],
  ];
  for (const [name, part] of parts) {
    const b = await box(part);
    assert.ok(b.y >= 0 && b.y + b.height <= size.height + 1, `${name} is on the first screen: ${b.y} + ${b.height} of ${size.height}`);
  }
  await page.getByRole("heading", { name: /^Contracts on/ }).waitFor();
  // The status bar's link to them, under the terminal.
  await page.getByRole("link", { name: "Contracts", exact: true }).click();
  await page.waitForFunction(() => scrollY > 0);
  await page.evaluate(() => window.scrollTo(0, 0));

  await page.setViewportSize({ width: 390, height: 844 });
  const views = page.getByRole("navigation", { name: "Part of the terminal" });
  await views.getByRole("button", { name: "Trade", exact: true }).click();
  const buy = await box(button);
  // The order form scrolls inside its view: the button must not be under its edge either.
  const seen = await button.evaluate((e) => {
    const r = e.getBoundingClientRect();
    return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  });
  assert.ok(buy.y + buy.height <= 844 && seen, "on a phone the order button is in view without scrolling");
  const wide = await page.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth ? [] : [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth).map((e) => `${e.tagName}.${e.className}`),
  );
  assert.deepEqual(wide, [], "nothing is wider than a phone");
  await views.getByRole("button", { name: "Chart", exact: true }).click();
  await price.waitFor();
  assert.equal(await form(page).isVisible(), false);
  await page.setViewportSize(size);
  log("the terminal fits one screen, and a phone shows one part of it at a time");
}

/** A limit order far from the market rests, and goes when it is cancelled. */
async function rest(page: Page) {
  await pickKind(page, "Limit");
  await form(page).locator("#t-trigger").fill("1000");
  await sizeField(page).fill("100");
  await form(page).getByRole("button", { name: /^Buy BTC, .* at limit$/ }).click();
  await form(page).getByText("Placed. It waits for its price.").waitFor();
  await openTable(page, "Orders");
  await page.getByRole("button", { name: /^Cancel order/ }).click();
  await messages(page).getByText(/Cancelled\./).waitFor();
  await tables(page).getByText("No order waits.").waitFor();
  await pickKind(page, "Market");
  log("a limit order waited, and was cancelled");
}

/** With a position open, an order typed next to it brings the price at which the challenge ends nearer. */
async function together(page: Page) {
  const shown = form(page)
    .locator("dl > div")
    .filter({ has: page.getByText("Max loss hit at", { exact: true }) })
    .locator("dd");
  const now = async () => Number((await shown.innerText()).split(/\s/)[0]!.replaceAll(",", ""));
  const alone = await now();
  await sizeField(page).fill("3000");
  const both = await now();
  await sizeField(page).fill("");
  // 20 of 1,000 may be lost: 2 % of the price on the long held alone, 0.5 % on both.
  assert.ok(both > alone * 1.01, `the challenge ends at ${both} with the new order, and at ${alone} without`);
  log(`3,000 more would bring the end from ${alone} to ${both}`);
}

/** Two positions, closed with one button. */
async function closeAll(page: Page) {
  await openTable(page, "Positions");
  for (const symbol of ["BTC", "ETH"]) {
    await pickMarket(page, symbol);
    await sizeField(page).fill("100");
    await orderButton(page, `Buy ${symbol}`).click();
    await page.getByRole("row", { name: new RegExp(`^${symbol} long`) }).waitFor();
  }
  await page.getByRole("button", { name: "Close all 2", exact: true }).click();
  // It asks in its place first.
  await page.getByRole("group", { name: "Close 2 positions at the next price?" }).getByRole("button", { name: "Close all", exact: true }).click();
  // It goes on while the reader looks at something else.
  await openTable(page, "Orders");
  await openTable(page, "Positions");
  await flat(page).waitFor();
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
  // A challenge's page goes by its own number. That of its account now is another one from phase 2 on, and has no page.
  const links = await page.locator('a[href^="/account/"]').evaluateAll((all) => all.map((a) => [a.getAttribute("href"), a.textContent]));
  assert.ok(links.length > 0, "/transparency links to challenges");
  for (const [href, text] of links) assert.equal(href, `/account/${text!.split("#")[1]}`);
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
    const id = BigInt(account.split("/").pop()!);
    log(`bought Sprint with XLM: ${account}`);

    const toasts = messages(page);
    const message = toasts.getByRole("button", { name: "Dismiss", exact: true });
    await layout(page);
    await chart(page);
    await sizeField(page).fill("1000");
    // With the keyboard, which must stay on the button while it cannot be pressed again.
    await orderButton(page, "Buy BTC").press("Enter");
    const placed = Date.now();
    // The button itself says that the order is on its way.
    await form(page).getByRole("button", { name: "Submitting…", exact: true }).waitFor({ timeout: 1_000 });
    assert.ok(await page.evaluate(() => document.activeElement?.matches('#t-ticket button[aria-disabled="true"]')), "the order button keeps the focus");
    // What came of it is said under the button. A fill can be there as soon as the order has landed.
    await form(page).getByText(/Waiting for the \d\d:\d\d:\d\d price|Filled at/).waitFor({ timeout: 20_000 });
    // The region holds the one message shown, and is as large as it.
    await message.waitFor();
    const toast = (await toasts.boundingBox())!;
    assert.ok(apart(toast, (await chartPanel(page).boundingBox())!), "the message does not cover the chart");
    assert.ok(apart(toast, (await form(page).boundingBox())!), "the message does not cover the order form");
    await form(page).getByText(/Filled at [\d,.]+/).waitFor({ timeout: 20_000 });
    const took = (Date.now() - placed) / 1000;
    assert.ok(took < 20, `the order filled ${took} s after the click`);
    const close = page.getByRole("button", { name: "Close BTC long", exact: true });
    await close.waitFor({ timeout: 1_000 });
    log(`a market order opened a BTC long ${took.toFixed(1)} s after the click`);
    await together(page);

    // The row's Exits button opens both exits in the row, with prices to start from.
    await page.getByRole("button", { name: "Exits of BTC long", exact: true }).click();
    const exit = page.getByLabel("Stop loss of BTC long, not saved", { exact: true });
    assert.ok(Number(await exit.inputValue()) > 0);
    await exit.fill("1"); // far away: it must not close the position here
    await page.getByLabel("Take profit of BTC long, not saved", { exact: true }).fill(""); // a stop loss alone
    await page.getByRole("row", { name: /^BTC long/ }).getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Change the stop loss of BTC long, 1.000", exact: true }).waitFor({ timeout: 30_000 });
    log("the position has a stop loss");

    await close.click();
    const closing = Date.now();
    const pending = page.getByRole("row", { name: /^BTC long/ }).locator("button[aria-busy=true]");
    await pending.waitFor({ timeout: 500 });
    assert.ok(await pending.isDisabled(), "the button cannot be pressed twice");
    await flat(page).waitFor({ timeout: 30_000 });
    log(`the position closed ${((Date.now() - closing) / 1000).toFixed(1)} s after the click, and showed at once that it would`);

    await openTable(page, "Trades");
    const trade = page.getByRole("row", { name: /BTC long/ });
    await trade.waitFor({ timeout: 10_000 });
    // No keeper runs on the local network, so nothing has written the fill yet.
    if (NETWORK === "local") await trade.getByText("being written on chain").waitFor({ timeout: 1_000 });
    log("the trade is among the closed ones, whether or not it is written on chain yet");
    await openTable(page, "Equity");
    await page.getByRole("img", { name: /^Equity from/ }).waitFor();
    log("the equity curve is drawn");
    await message.waitFor({ state: "detached", timeout: 15_000 });

    // Who may trade the account is in the menu under its name, in the top bar.
    await accountButton(page, id).click();
    await page.getByRole("button", { name: /^Agent access/ }).click();
    const access = page.getByRole("dialog", { name: "Who may trade this account" });
    // With no agent yet, its form is open at once.
    await access.getByRole("button", { name: "Make a new key for it" }).click();
    await access.getByRole("button", { name: "Give it access" }).click();
    await access.getByRole("button", { name: "I have saved its key" }).click();
    await access.getByRole("button", { name: "Remove its access" }).click();
    await toasts.getByText("Only you can trade this account now.").waitFor();
    await access.getByRole("button", { name: "Let an AI agent trade this account" }).waitFor();
    await access.getByRole("button", { name: "Close", exact: true }).click();
    await access.waitFor({ state: "hidden" });
    log("an agent's key got access and lost it again");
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
    if (process.env.ORDEAL_E2E_FULL) {
      await tradeTo(page, id, 1_010);
      await moveOn(page, id, "Open the funded account", Stage.Funded, "Funded");
      await tradeTo(page, id, 1_020);
      const claim = page.getByRole("button", { name: /^Claim/ });
      await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => /^Claim/.test(b.textContent ?? "") && !b.ariaDisabled), undefined, {
        timeout: 400_000,
      });
      await claim.click();
      await page.getByText("Paid so far", { exact: true }).first().waitFor();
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
