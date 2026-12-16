export const RESOLUTION: number;
export const DECIMALS: number;
export const TICKS: number;
export const ASSETS: Record<string, [start: number, seed: number]>;
export function syntheticSeries(start: number, seed: number): string[];
export function pingPong(k: number, n?: number): number;
