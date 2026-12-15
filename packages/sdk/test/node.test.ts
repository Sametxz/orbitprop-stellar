import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultNetworkName } from "../src/node.js";

test("without ORBIT_NETWORK, local only when a local deployment exists, else testnet", () => {
  const root = mkdtempSync(join(tmpdir(), "orbit-"));
  const saved = process.env.ORBIT_NETWORK;
  try {
    delete process.env.ORBIT_NETWORK;
    assert.equal(defaultNetworkName(root), "testnet");
    mkdirSync(join(root, "deployments"));
    writeFileSync(join(root, "deployments", "local.json"), "{}");
    assert.equal(defaultNetworkName(root), "local");
    process.env.ORBIT_NETWORK = "testnet";
    assert.equal(defaultNetworkName(root), "testnet");
  } finally {
    if (saved === undefined) delete process.env.ORBIT_NETWORK;
    else process.env.ORBIT_NETWORK = saved;
    rmSync(root, { recursive: true, force: true });
  }
});
