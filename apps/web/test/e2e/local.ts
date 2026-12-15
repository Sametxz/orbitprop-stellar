// The main journey in a real browser, against the local network: connect a
// guest key, buy Sprint with XLM, open and close a position, write the result
// on chain, find the trade in the history, replay the account on /verify.
//
// Run: pnpm --filter @orbitprop/web e2e (needs `pnpm deploy:local`, a built
// app, and Chrome, or Edge on Windows; ORBIT_E2E_BROWSER picks another
// channel). It starts its own server on port 3105. No keeper is needed.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chromium } from "playwright-core";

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
    await page.getByLabel(/^Size, BTC exposure$/).fill("1000");
    await page.getByRole("button", { name: "Buy BTC", exact: true }).click();
    await messages.getByText(/Order #\d+ placed/).waitFor();
    const close = page.getByRole("button", { name: "Close", exact: true });
    await close.waitFor();
    log("a market order opened a BTC long");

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
