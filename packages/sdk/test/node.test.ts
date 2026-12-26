import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultNetworkName, refuseMisnamed } from "../src/node.js";

test("without ORDEAL_NETWORK, local only when a local deployment exists, else testnet", () => {
  const root = mkdtempSync(join(tmpdir(), "ordeal-"));
  const saved = process.env.ORDEAL_NETWORK;
  try {
    delete process.env.ORDEAL_NETWORK;
    assert.equal(defaultNetworkName(root), "testnet");
    mkdirSync(join(root, "deployments"));
    writeFileSync(join(root, "deployments", "local.json"), "{}");
    assert.equal(defaultNetworkName(root), "local");
    process.env.ORDEAL_NETWORK = "testnet";
    assert.equal(defaultNetworkName(root), "testnet");
  } finally {
    if (saved === undefined) delete process.env.ORDEAL_NETWORK;
    else process.env.ORDEAL_NETWORK = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a setting under another prefix is not passed over in silence", () => {
  const names = ["ORDEAL_AGENT_OWNER"];
  assert.throws(() => refuseMisnamed(names, { OLD_AGENT_OWNER: "G" }), /^Error: OLD_AGENT_OWNER is set, but the name of this setting is ORDEAL_AGENT_OWNER/);
  for (const env of [{}, { OLD_AGENT_OWNER: "" }, { OLD_AGENT_OWNER: "G", ORDEAL_AGENT_OWNER: "G" }, { OLD_OWNER: "G" }]) assert.doesNotThrow(() => refuseMisnamed(names, env));
});
