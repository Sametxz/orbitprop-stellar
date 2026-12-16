// Move a replaced program's free vault funds to the new one, in steps that
// each can fail (a network call, a thin market). A note on disk says how far
// the last run got, so that running it again neither loses funds that were
// already withdrawn nor converts or pays in anything twice.

/**
 * @param {object} io
 * @param {{ load(): object | undefined, save(note: object): void, clear(): void }} io.note
 * @param {() => bigint} io.free   the old vault's free funds
 * @param {() => bigint} io.held   the deployer's balance in the new token
 * @param {(amount: bigint) => void} io.withdraw   from the old vault to the deployer
 * @param {{ least(amount: bigint): Promise<bigint>, sell(amount: bigint, least: bigint): Promise<unknown> | unknown } | undefined} io.sale
 *   sells the old token for the new one, for at least what `least` says; undefined when they are the same
 * @param {(amount: bigint) => void} io.fund   from the deployer into the new vault
 * @returns {Promise<{ withdrawn: bigint, funded: bigint } | undefined>} undefined: nothing to move
 */
export async function moveFree({ note, free, held, withdraw, sale, fund }) {
  const read = () => {
    const n = note.load();
    return n && Object.fromEntries(Object.entries(n).map(([k, v]) => [k, k === "step" ? v : BigInt(v)]));
  };
  const write = (n) => note.save(Object.fromEntries(Object.entries(n).map(([k, v]) => [k, String(v)])));

  let n = read();
  if (!n) {
    const amount = free();
    if (amount <= 0n) return undefined;
    n = { step: "withdraw", amount, before: held() };
    write(n);
  }
  if (n.step === "withdraw") {
    // Less than the noted amount is free: the withdrawal went through and
    // only its answer was lost. (The free funds shrink in no other way, as
    // the old program no longer sells.)
    if (free() >= n.amount) withdraw(n.amount);
    n = { ...n, step: "convert" };
    write(n);
  }
  if (n.step === "convert") {
    let gained = n.amount;
    if (sale) {
      // A balance grown by what the last attempt asked for at least is a sale
      // whose answer was lost. Grown by less, somebody sent the deployer a
      // little, which anyone can.
      if (n.least === undefined || held() - n.before < n.least) {
        n = { ...n, least: await sale.least(n.amount) };
        write(n);
        await sale.sell(n.amount, n.least);
      }
      gained = held() - n.before;
      if (gained < n.least) throw new Error("the sale did not bring what it should; the withdrawn funds are with the deployer");
    }
    n = { ...n, step: "fund", gained, start: held() };
    write(n);
  }
  // The balance fell by the amount, but for a little somebody may have sent since: the payment went through.
  if (held() > n.start - (n.gained + 1n) / 2n) fund(n.gained);
  note.clear();
  return { withdrawn: n.amount, funded: n.gained };
}
