"use client";

import { useEffect } from "react";
import type { LandingPlan } from "./controls";

let started = false;

/**
 * Loads the page's drawings and controls once it is on screen. The page has
 * its own root layout, so leaving it is a full page load and the scripts
 * never need to be taken down (nor start twice in development).
 */
export function LandingScript({ plans, code }: { plans: Record<string, LandingPlan>; code: string }) {
  useEffect(() => {
    if (started) return;
    started = true;
    import("./controls").then((m) => m.start(plans, code), (e) => console.error("landing", e));
  }, [plans, code]);
  return null;
}
