// The venue numbers accounts from one counter. A transaction that opens an
// account names its storage in advance, by the number the simulation saw; if
// somebody else opens an account in between, the number moves on and the
// transaction would fail. So it names the storage of the next few numbers too.

import { SorobanDataBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

/** How many accounts may be opened by others between the simulation and the ledger. */
export const SPARE_ACCOUNTS = 4;
/** Room per spare account for what it may make the transaction write: the entries another purchase left there. */
const SPARE_BYTES = 2_500;
/** Room per spare account for the work of loading its entries. */
const SPARE_INSTRUCTIONS = 500_000;
/** Added to the fee limit per spare account, in stroops. What is not used is refunded. */
const SPARE_FEE = 250_000n;

/** A storage key of the form [name, number], as both contracts key their accounts and challenges. */
function numbered(key: xdr.LedgerKey): { contract: xdr.ScAddress; name: string; id: bigint } | undefined {
  if (key.type !== "contractData") return undefined;
  const { contract, key: k } = key.contractData;
  if (k.type !== "scvVec") return undefined;
  const v = scValToNative(k) as unknown;
  if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "string" || typeof v[1] !== "bigint") return undefined;
  return { contract, name: v[0], id: v[1] };
}

/**
 * The transaction data of a call that opens a venue account, with room for
 * the account to get one of the next `spare` numbers instead. Data of a call
 * that opens none is returned as it is.
 */
export function withSpareAccounts(data: xdr.SorobanTransactionData, spare = SPARE_ACCOUNTS): xdr.SorobanTransactionData {
  const { resources, resourceFee } = data;
  const written = resources.footprint.readWrite.map(numbered).filter((k) => k !== undefined);
  // The new account is the highest numbered one; only opening writes `Info`.
  const opened = written.filter((k) => k.name === "Info").reduce((max, k) => (k.id > max ? k.id : max), 0n);
  if (opened === 0n || spare === 0) return data;
  const extra: xdr.LedgerKey[] = [];
  for (let n = 1n; n <= BigInt(spare); n++) {
    for (const k of written) {
      if (k.id !== opened) continue;
      extra.push(
        xdr.LedgerKey.contractData(
          new xdr.LedgerKeyContractData({
            contract: k.contract,
            key: nativeToScVal([nativeToScVal(k.name, { type: "symbol" }), nativeToScVal(opened + n, { type: "u64" })]),
            durability: xdr.ContractDataDurability.persistent,
          }),
        ),
      );
    }
  }
  return new SorobanDataBuilder(data)
    .appendFootprint([], extra)
    .setResources(resources.instructions + spare * SPARE_INSTRUCTIONS, resources.diskReadBytes, resources.writeBytes + spare * SPARE_BYTES)
    .setResourceFee(BigInt(resourceFee) + BigInt(spare) * SPARE_FEE)
    .build();
}
