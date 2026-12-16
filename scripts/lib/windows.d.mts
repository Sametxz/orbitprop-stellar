export interface Window<M> {
  market: M;
  side: "long" | "short";
  entry: number;
  exit: number;
  gain: number;
}
export function bestWindow<M extends { symbol: string }>(o: {
  from: number;
  balance: number;
  floor: number;
  want: number;
  notional: number;
  fee: number;
  markets: M[];
  priceAt: (symbol: string, tick: number) => number;
  horizon?: number;
  margin?: number;
}): Window<M> | undefined;
