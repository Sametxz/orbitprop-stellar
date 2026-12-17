"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Side, Status, type Product } from "@orbitprop/sdk";
import { useSession } from "@/components/app/Session";
import { useAccount, type Account, type AccountLive, type AccountSetup } from "@/components/app/useAccount";
import { seriesOf, usePrices, type Prices } from "@/components/app/usePrices";
import { span, suggestExits } from "@/lib/candles";
import { assetName, displayName } from "@/lib/catalog";
import type { Edit, Suggest } from "@/lib/exits";
import { fillsOf, levelsOf, type FillMark, type Level } from "@/lib/levels";
import { windowOf } from "@/lib/market";
import { EMPTY, revised, type Draft } from "@/lib/order";
import { allowances, ifClosed } from "@/lib/risk";
import { standing, type Standing } from "@/lib/standing";
import type { Start } from "@/lib/watch";
import type { Acts } from "./useActs";
import { useAlerts, useNotices, useWarnings, type Alerts } from "./useAlerts";
import type { Order } from "./useOrder";

/** What the terminal knows before anything is done with it. */
export interface Base {
  id: bigint;
  /** "10K" */
  name: string;
  product: Product;
  /** What fees and rewards are paid in. */
  asset: string;
  a: Account;
  setup: AccountSetup;
  live: AccountLive;
  /** The account between its loss floors and its target. */
  s: Standing;
  /** The two equities below which the challenge ends, and how much of each limit is used. */
  floors: { daily: bigint; maxLoss: bigint };
  limits: ReturnType<typeof allowances>;
  /** What the balance would be if every position closed at the last prices. A target is reached with the balance. */
  closed: bigint;
  /** The reader owns the challenge and its account is open, so orders can be sent. */
  may: boolean;
  /** Every market's prices, and the one on screen. */
  prices: Prices;
  market: number;
  show: (market: number) => void;
  /** The newest price of the market on screen. */
  last?: bigint;
  /** The order form. Its prices are lines on the chart that can be dragged. */
  draft: Draft;
  change: (p: Partial<Draft>) => void;
  /** Exits of one position that were changed and not saved yet. */
  edit?: Edit;
  setEdit: (e: Edit | undefined) => void;
  /** A stop loss and a take profit to start from. */
  suggest: Suggest;
  levels: Level[];
  fills: FillMark[];
  alerts: Alerts;
}

/**
 * Everything the terminal shows and does. Its panels read it with
 * {@link useTerm} and only draw: what is true of the account, the market on
 * screen, the order being typed and the exits being moved is kept in hooks.
 */
export interface Term extends Base {
  order: Order;
  acts: Acts;
}

export const TermContext = createContext<Term | undefined>(undefined);

export function useTerm(): Term {
  const t = useContext(TermContext);
  if (!t) throw new Error("useTerm outside the terminal");
  return t;
}

export interface Opened {
  id: bigint;
  product: Product;
  a: Account;
  /** Missing while its account is being read. */
  base?: Base;
}

/** The terminal of a challenge. */
export function useTerminal(id: bigint, product: Product, start?: Start): Opened {
  const alerts = useAlerts();
  const a = useAccount(id, start, alerts.on);
  useNotices(a, alerts.on);
  const prices = usePrices(a.setup, a.pulse?.newest);
  const base = useBase({ id, product, a, prices, alerts });
  useWarnings(base, alerts.on);
  return { id, product, a, base };
}

/** What follows from the account, its prices and what the reader picks and types. */
export function useBase({ id, product, a, prices, alerts }: Pick<Base, "id" | "product" | "a" | "prices" | "alerts">): Base | undefined {
  const { deployment } = useSession();
  const { live, setup } = a;
  const { h } = a.history;

  const [market, setMarket] = useState(0);
  /** One market's prices mean nothing on another: each keeps what was typed for it. */
  const typed = useRef(new Map<number, Pick<Draft, "trigger" | "stopLoss" | "takeProfit">>());
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const change = useCallback((p: Partial<Draft>) => setDraft((d) => revised(d, p)), []);
  const [editing, setEdit] = useState<Edit>();
  // A position that has closed leaves nothing to save.
  const edit = live?.view.state.positions.some((p) => p.id === editing?.position) ? editing : undefined;
  // A new stage runs on a new account.
  const account = live?.challenge.account;
  useEffect(() => {
    typed.current.clear();
    setDraft(EMPTY);
    setEdit(undefined);
  }, [account]);
  const show = useCallback(
    (next: number) => {
      if (next === market) return;
      const { trigger, stopLoss, takeProfit } = draft;
      typed.current.set(market, { trigger, stopLoss, takeProfit });
      setMarket(next);
      change(typed.current.get(next) ?? { trigger: "", stopLoss: "", takeProfit: "" });
    },
    [market, change, draft],
  );

  const { ticks } = seriesOf(prices, market);
  const recent = useMemo(() => (setup ? span(ticks, windowOf(setup.info.resolution)) : undefined), [ticks, setup]);
  const suggest = useCallback<Suggest>((side, at) => suggestExits(side === Side.Long, at, recent), [recent]);

  const may = a.mine && live?.view.state.status === Status.Active;
  const s = useMemo(() => live && standing(product, live.evaluation.stage, { ...live.view.state, equity: live.view.equity }), [live, product]);
  const levels = useMemo(
    () =>
      live && setup && s
        ? levelsOf({
            state: live.view.state,
            equity: live.view.equity,
            marks: live.marks,
            decimals: setup.decimals,
            feePpm: setup.info.limits.fee_ppm,
            market,
            floor: s.floor,
            draft: may ? draft : undefined,
            edit,
            change,
            setEdit: may && !a.locked ? setEdit : undefined,
          })
        : [],
    [live, setup, s, market, draft, edit, may, a.locked, change],
  );
  const fills = useMemo(() => fillsOf(h, market), [h, market]);

  if (!live || !setup || !s) return undefined;
  return {
    id,
    name: displayName(product.name),
    product,
    asset: assetName(deployment),
    a,
    setup,
    live,
    s,
    floors: { daily: s.daily, maxLoss: s.maxLoss },
    limits: allowances(product, s, live.view.state),
    closed: ifClosed(s.equity, live.view.state.positions, setup.info.limits.fee_ppm),
    may,
    prices,
    market,
    show,
    last: ticks.at(-1)?.price,
    draft,
    change,
    edit,
    setEdit,
    suggest,
    levels,
    fills,
    alerts,
  };
}
