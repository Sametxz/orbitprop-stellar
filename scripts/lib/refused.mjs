// Put a call that a contract refuses on chain, so the refusal is a failed
// transaction anyone can look up, not only a simulation's answer.
//
// A refused call has no usable simulation (it fails), so its footprint and
// resources come from simulating the same function as someone allowed to
// call it: the refused call fails at its permission check, before it reads
// anything the allowed call does not.

/**
 * @param {typeof import("@stellar/stellar-sdk")} S the stellar-sdk module
 * @param {import("@stellar/stellar-sdk").rpc.Server} server
 * @param {string} passphrase
 */
export function refusals(S, server, passphrase) {
  const { Address, Operation, TransactionBuilder, SorobanDataBuilder, rpc, xdr, BASE_FEE } = S;

  /** Authorization by the transaction's source account for exactly this call. */
  function sourceAuth(contractId, fn, args) {
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(contractId).toScAddress(),
            functionName: fn,
            args,
          }),
        ),
        subInvocations: [],
      }),
    });
  }

  async function build(source, contractId, fn, args, auth, data) {
    const account = await server.getAccount(source);
    const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: contractId, function: fn, args, auth }))
      .setTimeout(120);
    if (data) b.setSorobanData(data);
    return b.build();
  }

  /**
   * Send `fn(args)` signed by `attacker` and wait for it to fail on chain.
   * `allowed` is the same function called by someone allowed to (simulated
   * only). `authBySource`: the call authorizes the attacker's own address.
   * Returns the simulation's error and the failed transaction's hash; throws
   * if the call is not refused.
   */
  return async function landRefused({ attacker, contractId, fn, args, authBySource, allowed }) {
    const auth = authBySource ? [sourceAuth(contractId, fn, args)] : [];
    const sim = await server.simulateTransaction(await build(attacker.publicKey(), contractId, fn, args, auth));
    if (!rpc.Api.isSimulationError(sim)) throw new Error(`${fn} by ${attacker.publicKey()} was not refused`);
    const reason = /Error\([A-Za-z]+, ?#?\w+\)/.exec(sim.error)?.[0] ?? sim.error.split("\n")[0];

    const ok = await server.simulateTransaction(await build(allowed.source, contractId, fn, allowed.args, []));
    if (rpc.Api.isSimulationError(ok)) throw new Error(`the allowed ${fn} fails too: ${ok.error}`);
    const base = ok.transactionData.build();
    const r = base.resources; // XDR fields are properties in stellar-sdk 17
    const data = new SorobanDataBuilder(base)
      .setResources(Math.ceil(Number(r.instructions) * 1.5) + 1_000_000, r.diskReadBytes, r.writeBytes)
      .setResourceFee(BigInt(ok.minResourceFee) * 2n + 100_000n)
      .build();

    const tx = await build(attacker.publicKey(), contractId, fn, args, auth, data);
    tx.sign(attacker);
    const sent = await server.sendTransaction(tx);
    if (sent.status !== "PENDING") throw new Error(`${fn}: send ${sent.status}`);
    for (let i = 0; i < 40; i++) {
      const got = await server.getTransaction(sent.hash);
      if (got.status === "FAILED") return { reason, hash: sent.hash, ledger: got.ledger };
      if (got.status === "SUCCESS") throw new Error(`${fn} by ${attacker.publicKey()} succeeded: ${sent.hash}`);
      await new Promise((res) => setTimeout(res, 2_000));
    }
    throw new Error(`${fn}: ${sent.hash} not seen on chain`);
  };
}
