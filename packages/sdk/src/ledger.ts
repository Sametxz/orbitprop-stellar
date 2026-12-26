// Contract storage read straight from the ledger: many entries per request,
// and no contract runs. An account is read the same way whoever opened it, so
// what a stranger's contract would do when asked does not matter here.

import { Address, nativeToScVal, scValToNative, xdr, type rpc } from "@stellar/stellar-sdk";
import type { Challenge } from "@ordealprop/contracts/prop-challenge";
import * as venueGen from "@ordealprop/contracts/venue";
import { clientOptions, rpcServer, type Network } from "./net.js";
import { challengeFrom } from "./programs.js";

/** Most ledger keys one RPC request takes. */
export const KEYS_PER_REQUEST = 200;
/** Requests under way at once. */
const AT_ONCE = 4;

/** What was found, and the ledger up to which the RPC node knew (the oldest one, if it took several requests). */
export interface Read<T> {
  ledger: number;
  found: T[];
}

export interface StoredChallenge {
  program: string;
  challenge: Challenge;
}

/** A row of venue accounts that one program opened: `count` of them, from `first` on. */
export interface Row {
  program: string;
  first: bigint;
  count: bigint;
}

/** How many challenges somebody has bought from one program. */
export interface Bought {
  program: string;
  challenges: number;
}

export interface StoredAccount {
  id: bigint;
  info: venueGen.AccountInfo;
  state: venueGen.AccountState;
}

/** All that may change of a challenge, as written on chain at one ledger. */
export interface Standing {
  ledger: number;
  /** Differs whenever the challenge, its account or its delegate was written again. */
  version: string;
  /** The ledger at which the challenge or its account was last written: what was read at an earlier one is out of date. */
  written: number;
  challenge: Challenge;
  /** The account asked for. The challenge names another one once it has moved on. */
  state: venueGen.AccountState;
  /** The account's delegate while it may act. */
  delegate?: venueGen.Delegate;
  /** The newest tick in its price archive; none for an oracle without one. */
  head?: bigint;
}

/** The ledger key of what `contract` stores under `[name, of]`. */
export function entryKey(contract: string, name: string, of: bigint | string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvVec([
        nativeToScVal(name, { type: "symbol" }),
        typeof of === "bigint" ? nativeToScVal(of, { type: "u64" }) : new Address(of).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

const udt = (name: string) => xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
const INFO = udt("AccountInfo");
const STATE = udt("AccountState");
const DELEGATE = udt("Delegate");

/** Reads the venue's accounts and the programs' challenges in bulk. */
export class LedgerReader {
  private readonly server: Pick<rpc.Server, "getLedgerEntries">;
  private readonly client: venueGen.Client;

  constructor(
    network: Network,
    readonly venue: string,
    server?: Pick<rpc.Server, "getLedgerEntries">,
  ) {
    this.server = server ?? rpcServer(network);
    this.client = new venueGen.Client({ ...clientOptions(network), contractId: venue });
  }

  /** The venue accounts each of `programs` has opened; one that has opened none is left out. */
  async opened(programs: readonly string[]): Promise<Read<Row>> {
    const { ledger, found } = await this.entries(programs.map((p) => entryKey(this.venue, "Manager", p)));
    return {
      ledger,
      found: found.map(({ key, val }) => {
        const [, program] = scValToNative(key) as [string, string];
        const { first, count } = scValToNative(val) as { first: bigint; count: bigint };
        return { program, first, count };
      }),
    };
  }

  /**
   * The challenges of `programs` among `ids`. A challenge's id is the venue
   * account opened for it, so ids of other accounts have none.
   */
  async challenges(programs: readonly string[], ids: readonly bigint[]): Promise<Read<StoredChallenge>> {
    const { ledger, found } = await this.entries(programs.flatMap((p) => ids.map((id) => entryKey(p, "Challenge", id))));
    return {
      ledger,
      found: found.map(({ contract, val }) => ({ program: contract, challenge: challengeFrom(scValToNative(val) as object) })),
    };
  }

  /** How many challenges `trader` has bought from each of `programs`; one they bought nothing from is left out. */
  async bought(programs: readonly string[], trader: string): Promise<Read<Bought>> {
    const { ledger, found } = await this.entries(programs.map((p) => entryKey(p, "Trader", trader)));
    return { ledger, found: found.map(({ contract, val }) => ({ program: contract, challenges: (scValToNative(val) as bigint[]).length })) };
  }

  /** The accounts among `ids` that `key` may trade as their delegate now, and the ledger until which it may. */
  async delegatedTo(key: string, ids: readonly bigint[]): Promise<Read<{ account: bigint; until: number }>> {
    const { ledger, found } = await this.entries(ids.map((id) => entryKey(this.venue, "Delegate", id)));
    return {
      ledger,
      found: found.flatMap(({ key: at, val }) => {
        const d = this.client.spec.scValToNative<venueGen.Delegate>(val, DELEGATE);
        return d.key === key && ledger <= d.until_ledger ? [{ account: (scValToNative(at) as [string, bigint])[1], until: d.until_ledger }] : [];
      }),
    };
  }

  /** The accounts among `ids` that exist: their terms and their state as written on chain. */
  async accounts(ids: readonly bigint[]): Promise<Read<StoredAccount>> {
    const { ledger, found } = await this.entries(ids.flatMap((id) => [entryKey(this.venue, "Info", id), entryKey(this.venue, "State", id)]));
    const parts = new Map<bigint, Partial<StoredAccount>>();
    for (const { key, val } of found) {
      const [name, id] = scValToNative(key) as [string, bigint];
      const part = parts.get(id) ?? {};
      if (name === "Info") part.info = this.client.spec.scValToNative<venueGen.AccountInfo>(val, INFO);
      else part.state = this.client.spec.scValToNative<venueGen.AccountState>(val, STATE);
      parts.set(id, part);
    }
    const whole = [...parts].flatMap(([id, { info, state }]) => (info && state ? [{ id, info, state }] : []));
    return { ledger, found: whole };
  }

  /**
   * A challenge of `program` and the venue account it runs on, with the
   * newest tick of the archive that prices it: one request, so it can be asked
   * often. Nothing if either is not there.
   */
  async standing(program: string, challenge: bigint, account: bigint, oracle: string): Promise<Standing | undefined> {
    const { ledger, found } = await this.entries([
      entryKey(program, "Challenge", challenge),
      entryKey(this.venue, "State", account),
      entryKey(this.venue, "Delegate", account),
      instanceKey(oracle),
    ]);
    const of = (contract: string, name: string) => found.find((f) => f.contract === contract && f.key.type === "scvVec" && (scValToNative(f.key) as unknown[])[0] === name);
    const [c, s, d] = [of(program, "Challenge"), of(this.venue, "State"), of(this.venue, "Delegate")];
    if (!c || !s) return undefined;
    const delegate = d && this.client.spec.scValToNative<venueGen.Delegate>(d.val, DELEGATE);
    const head = instanceStore(found.filter((f) => f.contract === oracle))?.get("Head");
    return {
      ledger,
      version: [c, s, d].map((e) => e?.modified ?? 0).join(),
      written: Math.max(c.modified ?? 0, s.modified ?? 0),
      challenge: challengeFrom(scValToNative(c.val) as object),
      state: this.client.spec.scValToNative<venueGen.AccountState>(s.val, STATE),
      delegate: delegate && ledger <= delegate.until_ledger ? delegate : undefined,
      head: typeof head === "bigint" ? head : undefined,
    };
  }

  private entries(keys: xdr.LedgerKey[]) {
    return readEntries(this.server, keys);
  }
}

/** What a contract keeps under one key. */
export interface StoredEntry {
  contract: string;
  key: xdr.ScVal;
  val: xdr.ScVal;
  /** The ledger it was last written at. */
  modified?: number;
}

/** The ledger key of what a contract keeps with itself. */
export const instanceKey = (contract: string): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

/** What a contract keeps with itself, by name; the parts of a longer key are put together with spaces. None if it is not among `found`. */
export function instanceStore(found: readonly StoredEntry[]): Map<string, unknown> | undefined {
  const val = found.map((f) => f.val).find((v) => v.type === "scvContractInstance");
  return val && new Map((val.instance.storage ?? []).map((e) => [(scValToNative(e.key) as unknown[]).flat().join(" "), scValToNative(e.val)]));
}

/** The entries there are under `keys`, as few requests as it takes. */
export async function readEntries(server: Pick<rpc.Server, "getLedgerEntries">, keys: readonly xdr.LedgerKey[]): Promise<Read<StoredEntry>> {
  const requests = Array.from({ length: Math.ceil(keys.length / KEYS_PER_REQUEST) }, (_, i) => keys.slice(i * KEYS_PER_REQUEST, (i + 1) * KEYS_PER_REQUEST));
  const found: StoredEntry[] = [];
  let ledger = Infinity;
  for (let i = 0; i < requests.length; i += AT_ONCE) {
    for (const res of await Promise.all(requests.slice(i, i + AT_ONCE).map((r) => server.getLedgerEntries(...r)))) {
      ledger = Math.min(ledger, res.latestLedger);
      for (const { val, lastModifiedLedgerSeq: modified } of res.entries) {
        if (val.type !== "contractData") continue;
        const { contract, key, val: value } = val.contractData;
        found.push({ contract: Address.fromScAddress(contract).toString(), key, val: value, modified });
      }
    }
  }
  return { ledger, found };
}
