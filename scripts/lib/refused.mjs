// Put a call that a contract refuses on chain, so the refusal is a failed
// transaction anyone can look up, not only a simulation's answer.
//
// A refused call has no usable simulation (it fails), so its footprint and
// resources come from simulating the same function as someone allowed to
// call it. That caller must take the same path up to the permission check
// (e.g. a delegate, not the owner, when the check reads the delegate entry).
// The failed transaction's diagnostic events must then show the expected
// error; a footprint or budget failure is reported, never recorded as a
// refusal. (The ledger itself records only that the call trapped; the error
// code is in the diagnostic events the RPC keeps with the transaction.)

/**
 * The first error in a transaction's diagnostic events (from getTransaction),
 * as "Error(Contract, #3)", "Error(Auth, InvalidAction)" or
 * "Error(Storage, ExceededLimit)"; "unknown" when there is none.
 */
export function diagnosticError(S, got) {
  for (const e of got.diagnosticEventsXdr ?? []) {
    const [name, err] = e.event.body.v0.topics;
    let n;
    try {
      n = S.scValToNative(name);
    } catch {
      continue;
    }
    if (n !== "error" || !err) continue;
    let v;
    try {
      v = S.scValToNative(err);
    } catch {
      return "unknown";
    }
    if (v?.type === "contract") return `Error(Contract, #${v.code})`;
    const kind = String(v?.errorType ?? v?.type).replace(/^sce/, "");
    const value = String(v?.value ?? v?.code).replace(/^scec/, "");
    return `Error(${kind}, ${value})`;
  }
  return "unknown";
}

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
   * `expect`: the error the chain must report, as "Error(Contract, #3)" or
   * "Error(Auth, InvalidAction)". Returns that error and the failed
   * transaction's hash; throws if the call is not refused, or is refused for
   * another reason.
   */
  return async function landRefused({ attacker, contractId, fn, args, authBySource, allowed, expect }) {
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
      if (got.status === "FAILED") {
        const onChain = diagnosticError(S, got);
        if (onChain !== expect || reason !== expect) {
          throw new Error(`${fn}: expected ${expect}; simulation said ${reason}, the chain ${onChain} (tx ${sent.hash})`);
        }
        return { reason: onChain, hash: sent.hash, ledger: got.ledger };
      }
      if (got.status === "SUCCESS") throw new Error(`${fn} by ${attacker.publicKey()} succeeded: ${sent.hash}`);
      await new Promise((res) => setTimeout(res, 2_000));
    }
    throw new Error(`${fn}: ${sent.hash} not seen on chain`);
  };
}
