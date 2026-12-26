import assert from "node:assert/strict";
import test from "node:test";
import { Side } from "@ordealprop/sdk";
import { actOf, takesKeys } from "../lib/keys.ts";

const press = (key: string, more = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, repeat: false, isComposing: false, defaultPrevented: false, ...more });
const here = { typing: false, covered: false, may: true, markets: 3 };
const ALL = [..."abcdefghijklmnopqrstuvwxyz0123456789?[]/ ", "Enter", "Escape", "Delete", "Backspace", "Tab", "ArrowUp", "F1", "F5"];

test("no key sends, closes or cancels: each only looks around or fills the form", () => {
  const does = new Set(ALL.flatMap((k) => actOf(press(k), here)?.do ?? []));
  assert.deepEqual([...does].sort(), ["candles", "draft", "fold", "full", "help", "market", "size", "tool"]);
  for (const k of ["Enter", "Escape", "Delete", "Backspace", " "]) assert.equal(actOf(press(k), here), undefined);
});

test("nothing while typing, under a window, held down, or with another key", () => {
  for (const k of ALL) {
    assert.equal(actOf(press(k), { ...here, typing: true }), undefined);
    assert.equal(actOf(press(k), { ...here, covered: true }), undefined);
    for (const more of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { repeat: true }, { isComposing: true }, { defaultPrevented: true }]) assert.equal(actOf(press(k, more), here), undefined);
  }
});

test("a visitor has no form to fill, but looks around as anyone does", () => {
  assert.deepEqual([..."bsmlkz"].map((k) => actOf(press(k), { ...here, may: false })), Array(6).fill(undefined));
  assert.deepEqual(actOf(press("2"), { ...here, may: false }), { do: "market", market: 1 });
  assert.deepEqual(actOf(press("f"), { ...here, may: false }), { do: "full" });
  assert.deepEqual(actOf(press("D"), { ...here, may: false }), { do: "fold" });
  assert.deepEqual(actOf(press("h"), { ...here, may: false }), { do: "tool", tool: "level" });
});

test("markets by number, and letters also as capitals", () => {
  assert.deepEqual(actOf(press("3"), here), { do: "market", market: 2 });
  assert.equal(actOf(press("4"), here), undefined);
  assert.deepEqual(actOf(press("B"), here), { do: "draft", side: Side.Long });
});

test("fields and menus keep their letters; buttons and links do not", () => {
  assert.equal(takesKeys({ tagName: "INPUT", type: "text" }), true);
  assert.equal(takesKeys({ tagName: "INPUT", type: "checkbox" }), false);
  assert.equal(takesKeys({ tagName: "BUTTON", getAttribute: () => null }), false);
  assert.equal(takesKeys({ tagName: "LI", getAttribute: () => "option" }), true);
  assert.equal(takesKeys({ tagName: "BUTTON", getAttribute: () => "menuitemcheckbox" }), true);
  assert.equal(takesKeys(null), false);
});
