import assert from "node:assert/strict";
import { test } from "node:test";
import { moveFree } from "./move.mjs";

/**
 * Old vault, deployer and new vault in memory. `failAt` makes the n-th
 * change fail, before it takes effect or (with `late`) after it.
 */
function world({ same = false, failAt = 0, late = false } = {}) {
  const w = { old: 500n, xlm: 0n, usdc: 7n, vault: 0n, note: undefined, changes: 0, failAt };
  const change = (apply) => {
    const fails = ++w.changes === w.failAt;
    if (fails && !late) throw new Error("network");
    apply();
    if (fails) throw new Error("answer lost");
  };
  w.io = {
    note: {
      load: () => w.note && JSON.parse(w.note),
      save: (n) => void (w.note = JSON.stringify(n)),
      clear: () => void (w.note = undefined),
    },
    free: () => w.old,
    held: () => w.usdc,
    withdraw: (a) => change(() => ((w.old -= a), same ? (w.usdc += a) : (w.xlm += a))),
    sale: same
      ? undefined
      : {
          least: async (a) => (a / 5n) * 98n / 100n,
          sell: async (a, least) => change(() => (assert.ok(a / 5n >= least), (w.xlm -= a), (w.usdc += a / 5n))),
        },
    fund: (a) => change(() => ((w.usdc -= a), (w.vault += a))),
  };
  return w;
}

for (const same of [false, true]) {
  const unit = same ? "the same token" : "another token";
  const paid = same ? 500n : 100n;

  test(`moves the free funds (${unit})`, async () => {
    const w = world({ same });
    assert.deepEqual(await moveFree(w.io), { withdrawn: 500n, funded: paid });
    assert.deepEqual([w.old, w.xlm, w.usdc, w.vault, w.note], [0n, 0n, 7n, paid, undefined]);
    assert.equal(await moveFree(w.io), undefined);
  });

  for (let failAt = 1; failAt <= (same ? 2 : 3); failAt++) {
    for (const late of [false, true]) {
      test(`a second run finishes after change ${failAt} failed ${late ? "late" : "early"} (${unit})`, async () => {
        const w = world({ same, failAt, late });
        await assert.rejects(moveFree(w.io));
        await moveFree(w.io);
        assert.deepEqual([w.old, w.xlm, w.usdc, w.vault, w.note], [0n, 0n, 7n, paid, undefined]);
      });

      test(`a little money sent to the deployer between the runs changes nothing (change ${failAt} failed ${late ? "late" : "early"}, ${unit})`, async () => {
        const w = world({ same, failAt, late });
        await assert.rejects(moveFree(w.io));
        w.usdc += 1n;
        const moved = await moveFree(w.io);
        // It ends up in the vault or stays with the deployer; all of the old vault's money arrives.
        assert.deepEqual([w.old, w.xlm, w.usdc + w.vault, w.note], [0n, 0n, 7n + paid + 1n, undefined]);
        assert.ok(w.vault >= paid && moved.funded === w.vault, `${w.vault}`);
      });
    }
  }
}
