// Which CI run's contracts may be deployed. Anyone who opens a pull request
// has a workflow run of their own, with a workflow file and an artifact of
// their own making; only what CI built from a push to main counts.

/** The contracts a release consists of. */
export const WASMS = ["demo_oracle.wasm", "prop_challenge.wasm", "reflector_adapter.wasm", "venue.wasm"];

/** Why the contracts of `run` (as `gh run view --json` gives it) may not be deployed, or undefined. */
export function refuseRun(run) {
  if (run.workflowName !== "CI") return `it is a run of the workflow "${run.workflowName}", not CI`;
  if (run.event !== "push" || run.headBranch !== "main") return `it ran for a ${run.event} on ${run.headBranch}, not for a push to main`;
  if (run.conclusion !== "success") return `it did not succeed (${run.conclusion || "still running"})`;
  return undefined;
}

/** The hashes a run recorded ("<sha256>  <file>" a line), by file: every contract once, and nothing else. */
export function recordedHashes(text) {
  const lines = text.trim().split("\n").map((l) => l.trim().split(/\s+\*?/));
  const names = lines.map(([, name]) => name).sort();
  if (names.join() !== WASMS.join()) throw new Error(`CI recorded hashes for ${names.join(", ") || "nothing"}, not for ${WASMS.join(", ")}`);
  for (const [hash, name] of lines) if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`the hash CI recorded for ${name} is none`);
  return Object.fromEntries(lines.map(([hash, name]) => [name, hash]));
}
