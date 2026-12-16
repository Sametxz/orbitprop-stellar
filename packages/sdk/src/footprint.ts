// A transaction names its storage and its limits in advance, as the simulation
// saw them. Three things can move on before it is in a ledger, and it would
// fail: the venue numbers a program's accounts in a row, so somebody else may
// buy a challenge in between; another price may become final, which a trader's
// write settles first; and an account that somebody advances may get another
// order, so that there is more to write. Each kind of transaction gets room
// for that.

import { SorobanDataBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";

/** How many accounts the program may open for others between the simulation and the ledger. */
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

/** Room for the work of settling a few more ticks (about 1M instructions each with one market, and more with more). */
const TICKS_INSTRUCTIONS = 8_000_000;
/** Room for what those ticks may add to the account's entry: fills that open a position or close one. */
const TICKS_BYTES = 1_000;
/** Added to the fee limit, in stroops: mostly rent for a larger entry. What is not used is refunded. */
const TICKS_FEE = 2_000_000n;

/**
 * The transaction data of a trader's write, with room to settle the ticks
 * that become final between its simulation and the ledger it lands in.
 * `prices` are the oracle entries those ticks are read from.
 */
export function withSpareTicks(data: xdr.SorobanTransactionData, prices: readonly xdr.LedgerKey[]): xdr.SorobanTransactionData {
  const { resources, resourceFee } = data;
  const { readOnly, readWrite } = resources.footprint;
  const id = (k: xdr.LedgerKey) => k.toXDR("base64");
  const known = new Set([...readOnly, ...readWrite].map(id));
  const extra = prices.filter((k) => !known.has(id(k)) && known.add(id(k)));
  return new SorobanDataBuilder(data)
    .appendFootprint(extra, [])
    .setResources(resources.instructions + TICKS_INSTRUCTIONS, resources.diskReadBytes, resources.writeBytes + TICKS_BYTES)
    .setResourceFee(BigInt(resourceFee) + TICKS_FEE)
    .build();
}

/** Room for an order placed on the account in the meantime. */
const ORDER_BYTES = 400;
/** Added to the fee limit per account, in stroops: rent for the larger entry. What is not used is refunded. */
const ORDER_FEE = 500_000n;

/** The transaction data of a call that advances `accounts` of others, with room for an order each places before it lands. */
export function withSpareOrders(data: xdr.SorobanTransactionData, accounts: number): xdr.SorobanTransactionData {
  const { resources, resourceFee } = data;
  return new SorobanDataBuilder(data)
    .setResources(resources.instructions, resources.diskReadBytes, resources.writeBytes + accounts * ORDER_BYTES)
    .setResourceFee(BigInt(resourceFee) + BigInt(accounts) * ORDER_FEE)
    .build();
}
