// Contract storage read straight from the ledger: many entries per request,
// and no contract runs. An account is read the same way whoever opened it, so
// what a stranger's contract would do when asked does not matter here.

import { Address, nativeToScVal, scValToNative, xdr, type rpc } from "@stellar/stellar-sdk";
import type { Challenge } from "@orbitprop/contracts/prop-challenge";
import * as venueGen from "@orbitprop/contracts/venue";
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

  private async entries(keys: xdr.LedgerKey[]): Promise<Read<{ contract: string; key: xdr.ScVal; val: xdr.ScVal }>> {
    const requests = Array.from({ length: Math.ceil(keys.length / KEYS_PER_REQUEST) }, (_, i) =>
      keys.slice(i * KEYS_PER_REQUEST, (i + 1) * KEYS_PER_REQUEST),
    );
    const found: { contract: string; key: xdr.ScVal; val: xdr.ScVal }[] = [];
    let ledger = Infinity;
    for (let i = 0; i < requests.length; i += AT_ONCE) {
      for (const res of await Promise.all(requests.slice(i, i + AT_ONCE).map((r) => this.server.getLedgerEntries(...r)))) {
        ledger = Math.min(ledger, res.latestLedger);
        for (const { val } of res.entries) {
          if (val.type !== "contractData") continue;
          const { contract, key, val: value } = val.contractData;
          found.push({ contract: Address.fromScAddress(contract).toString(), key, val: value });
        }
      }
    }
    return { ledger, found };
  }
}
