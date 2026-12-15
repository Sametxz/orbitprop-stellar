import assert from "node:assert/strict";
import test from "node:test";
import { walletError, watchingWindow } from "../lib/wallets.ts";

const never = () => new Promise<never>(() => undefined);
const host = (win: { closed: boolean } | null) => ({ open: (() => win) as unknown as Window["open"] });

test("a blocked wallet window ends the request with advice", async () => {
  const h = host(null);
  const open = h.open;
  await assert.rejects(
    watchingWindow(() => (h.open(), never()), h, 5),
    /blocked its window/,
  );
  assert.equal(h.open, open, "window.open is put back");
});

test("closing the wallet's window counts as declining", async () => {
  const win = { closed: false };
  const h = host(win);
  setTimeout(() => (win.closed = true), 10);
  const e = await watchingWindow(() => (h.open(), never()), h, 300).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.match(walletError("Albedo", e).message, /You declined in Albedo/);
});

test("an answer that arrives as the window closes still counts", async () => {
  const win = { closed: false };
  const h = host(win);
  const answer = () => {
    h.open();
    win.closed = true;
    return new Promise<string>((r) => setTimeout(() => r("signed"), 30));
  };
  assert.equal(await watchingWindow(answer, h, 10), "signed");
  // An extension answers without opening a window at all.
  assert.equal(await watchingWindow(async () => "signed", host(null), 5), "signed");
});
