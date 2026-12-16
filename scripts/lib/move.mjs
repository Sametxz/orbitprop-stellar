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
 * @param {((amount: bigint) => Promise<unknown> | unknown) | undefined} io.convert
 *   sell the old token for the new one; undefined when they are the same
 * @param {(amount: bigint) => void} io.fund   from the deployer into the new vault
 * @returns {Promise<{ withdrawn: bigint, funded: bigint } | undefined>} undefined: nothing to move
 */
export async function moveFree({ note, free, held, withdraw, convert, fund }) {
  const read = () => {
    const n = note.load();
    return n && { ...n, amount: BigInt(n.amount), before: BigInt(n.before), ...(n.gained ? { gained: BigInt(n.gained) } : {}) };
  };
  const write = (n) => note.save({ ...n, amount: String(n.amount), before: String(n.before), ...(n.gained ? { gained: String(n.gained) } : {}) });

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
    if (convert) {
      // A balance above the noted one is a sale whose answer was lost.
      if (held() <= n.before) await convert(n.amount);
      gained = held() - n.before;
      if (gained <= 0n) throw new Error("the sale brought nothing; the withdrawn funds are with the deployer");
    }
    n = { ...n, step: "fund", gained, start: String(held()) };
    write(n);
  }
  // The balance fell by the amount: the payment went through.
  if (held() > BigInt(n.start) - n.gained) fund(n.gained);
  note.clear();
  return { withdrawn: n.amount, funded: n.gained };
}
