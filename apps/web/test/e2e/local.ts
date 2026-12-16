// The main journey in a real browser, against the local network: connect a
// guest key, buy Sprint with XLM, open and close a position, write the result
// on chain, find the trade in the history, replay the account on /verify.
// Then pass phase 1 and go on with phase 2's new account. It knows what to
// buy because the demo series is public (see scripts/showcase.mjs).
// ORBIT_E2E_FULL=1 also passes phase 2 and claims a payout (about 10 minutes
// more).
//
// Run: pnpm --filter @orbitprop/web e2e (needs `pnpm deploy:local`, a built
// app, and Chrome, or Edge on Windows; ORBIT_E2E_BROWSER picks another
// channel). It starts its own server on port 3105. No keeper is needed.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chromium, type Page } from "playwright-core";
import { PropChallenge, Stage, Venue, rpcServer } from "@orbitprop/sdk";
import { loadDeployment, loadNetwork } from "@orbitprop/sdk/node";
import { ASSETS, RESOLUTION, pingPong, syntheticSeries } from "../../../../scripts/lib/series.mjs";
import { bestWindow } from "../../../../scripts/lib/windows.mjs";

const PORT = 3105;
const SITE = `http://localhost:${PORT}`;
const app = new URL("../../", import.meta.url);
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const channel = process.env.ORBIT_E2E_BROWSER ?? (process.platform === "win32" ? "msedge" : "chrome");

const t0 = Date.now();
const log = (text: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${text}`);

const server = spawn(process.execPath, [next, "start", "--port", String(PORT)], {
  cwd: app,
  env: { ...process.env, ORBIT_NETWORK: "local" },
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
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("the web server did not answer within a minute");
}

const network = loadNetwork("local");
const deployment = loadDeployment(network);
const program = new PropChallenge(network, deployment.contracts.prop_challenge.id);
const venue = new Venue(network, deployment.contracts.venue.id);
const rpc = rpcServer(network);
const seriesStart = deployment.contracts.demo_oracle!.t0!;
const series = Object.fromEntries(["BTC", "ETH"].map((s) => [s, syntheticSeries(...ASSETS[s]!).map(Number)]));
const SIZE = 4_800;

const chainTime = async () => Number((await rpc.getLatestLedger()).closeTime);
/** Wait until the last tick before tick `k`. */
async function beforeTick(k: number) {
  while ((await chainTime()) < seriesStart + (k - 1) * RESOLUTION) await new Promise((r) => setTimeout(r, 500));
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
    await page.getByLabel(`Size, ${symbol} exposure`).fill(String(SIZE));
    await page.getByRole("radio", { name: w.side === "long" ? "Long" : "Short", exact: true }).check();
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
  await page.locator(".desk-head .figure", { hasText: "Balance" }).getByText("1,000", { exact: true }).waitFor();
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
  const field = page.locator(".ticket").getByLabel("Stop loss");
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

async function journey() {
  const browser = await chromium.launch({ channel });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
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

    const messages = page.locator(".messages");
    await chart(page);
    await page.getByLabel(/^Size, BTC exposure$/).fill("1000");
    await page.getByRole("button", { name: "Buy BTC", exact: true }).click();
    await messages.getByText(/Order #\d+ placed/).waitFor();
    const close = page.getByRole("button", { name: "Close", exact: true });
    await close.waitFor();
    log("a market order opened a BTC long");

    await page.getByRole("button", { name: "Set exits", exact: true }).click();
    await page.getByRole("button", { name: "Place a stop loss on the chart" }).last().click();
    const exit = page.locator(".brackets").getByLabel("Stop loss");
    assert.ok(Number(await exit.inputValue()) > 0);
    await exit.fill("1"); // far away: it must not close the position here
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("cell", { name: "1.000", exact: true }).waitFor();
    log("the position has a stop loss");

    await close.click();
    await messages.getByText(/It closes at the|queued/).waitFor();
    await page.getByText("No open position").waitFor();
    log("the position closed");

    await page.getByRole("radio", { name: "History" }).check();
    const trade = page.getByRole("row", { name: /BTC long/ });
    const write = page.getByRole("button", { name: "Write it now" });
    await trade.or(write).first().waitFor();
    if (await write.isVisible()) await write.click();
    await trade.waitFor();
    log("the trade is in the history, read from events");

    await page.getByRole("button", { name: "Let an AI agent trade this account" }).click();
    await page.getByRole("button", { name: "Make a new key for it" }).click();
    await page.getByRole("button", { name: "Give it access" }).click();
    await page.getByRole("button", { name: "I have saved its key" }).click();
    await page.getByRole("button", { name: "Remove its access" }).click();
    await messages.getByText("Only you can trade this account now.").waitFor();
    await page.getByRole("button", { name: "Let an AI agent trade this account" }).waitFor();
    log("an agent's key got access and lost it again");

    await page.getByRole("link", { name: "Verify this account yourself" }).click();
    await page.getByRole("button", { name: "Replay it" }).click();
    await page.getByText(/^Account \d+ follows the rules in all 2 fills\.$/).waitFor();
    log("the replay on /verify agrees with both fills");

    await page.goto(`${SITE}${account}`);
    const id = BigInt(account.split("/").pop()!);
    await tradeTo(page, id, 1_005);
    await moveOn(page, id, "Go to phase 2", Stage.Phase2, "Phase 2");
    if (process.env.ORBIT_E2E_FULL) {
      await tradeTo(page, id, 1_010);
      await moveOn(page, id, "Open the funded account", Stage.Funded, "Funded");
      await tradeTo(page, id, 1_020);
      const claim = page.getByRole("button", { name: /^Claim/ });
      await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => /^Claim/.test(b.textContent ?? "") && !b.disabled), undefined, {
        timeout: 400_000,
      });
      await claim.click();
      await page.getByText("Paid so far").waitFor();
      while ((await program.challenge(id)).paid === 0n) await new Promise((r) => setTimeout(r, 1000));
      assert.equal((await program.challenge(id)).paid, 8n * 10_000_000n, "the maximum reward is paid");
      await page.goto(`${SITE}/certificate/${id}`);
      await page.getByRole("heading", { name: "Funded." }).waitFor();
      log("the payout is claimed, and the certificate shows it");
    }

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
