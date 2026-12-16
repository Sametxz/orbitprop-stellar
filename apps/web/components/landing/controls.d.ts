/** A challenge as the page's script needs it; amounts in whole units. */
export interface LandingPlan {
  account: number;
  fee: number;
  max: number;
  /** Diameter of its moon, px: the area shows the maximum reward. */
  moon: number;
  /** In %. */
  rules: { p1: number; p2: number; daily: number; loss: number };
  leverage: string[];
  gap: string;
  href: string;
  /** XLM the fee costs now, and XLM per unit of the payment asset. */
  xlm?: string;
  rate?: string;
}
export function start(plans: Record<string, LandingPlan>, code: string): void;
