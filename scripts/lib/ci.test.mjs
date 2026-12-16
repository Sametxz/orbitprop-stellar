import assert from "node:assert/strict";
import { test } from "node:test";
import { WASMS, recordedHashes, refuseRun } from "./ci.mjs";

const good = { workflowName: "CI", event: "push", headBranch: "main", conclusion: "success" };

test("only a successful CI run for a push to main may be deployed", () => {
  assert.equal(refuseRun(good), undefined);
  assert.match(refuseRun({ ...good, event: "pull_request", headBranch: "main" }), /pull_request/);
  assert.match(refuseRun({ ...good, headBranch: "feature" }), /on feature/);
  assert.match(refuseRun({ ...good, event: "workflow_dispatch" }), /workflow_dispatch/);
  assert.match(refuseRun({ ...good, workflowName: "Other" }), /not CI/);
  assert.match(refuseRun({ ...good, conclusion: "failure" }), /did not succeed \(failure\)/);
  assert.match(refuseRun({ ...good, conclusion: "" }), /still running/);
});

test("every contract has one recorded hash, and nothing else has", () => {
  const hash = "ab".repeat(32);
  const lines = WASMS.map((w) => `${hash}  ${w}`);
  assert.deepEqual(recordedHashes(lines.join("\n") + "\n"), Object.fromEntries(WASMS.map((w) => [w, hash])));
  assert.deepEqual(recordedHashes([...lines].reverse().join("\r\n").replaceAll("  ", " *"))["venue.wasm"], hash);
  assert.throws(() => recordedHashes(lines.slice(1).join("\n")), /not for demo_oracle/);
  assert.throws(() => recordedHashes([...lines, `${hash}  ../../evil.wasm`].join("\n")), /evil/);
  assert.throws(() => recordedHashes([...lines, lines[0]].join("\n")), /CI recorded hashes/);
  assert.throws(() => recordedHashes(""), /not for/);
  assert.throws(() => recordedHashes(lines.join("\n").replace(hash, "no")), /is none/);
});
