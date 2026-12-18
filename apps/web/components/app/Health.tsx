"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { clock } from "@/lib/format";
import { canHelp, type SiteStatus } from "@/lib/status";
import { useSession } from "./Session";

/** How often a page that is in front asks how things stand. */
const ASK_MS = 60_000;

interface Seen {
  status?: SiteStatus;
  /** Something is late that this browser could write, if its visitor wants to. */
  canHelp: boolean;
  /** Write it, with a key made for that: only when the visitor asks. */
  help(): void;
  helping: boolean;
  /** What this browser did about it, or why it could not. */
  helped?: string;
}

const Ctx = createContext<Seen>({ canHelp: false, help: () => {}, helping: false });

/** How prices, keeper and vault are doing, for whoever wants to show it: one question a minute for the whole page. */
export const useHealth = (): Seen => useContext(Ctx);

export function HealthProvider({ children }: { children: ReactNode }) {
  const { network, deployment } = useSession();
  const [status, setStatus] = useState<SiteStatus>();
  const [helped, setHelped] = useState<string>();
  const [helping, setHelping] = useState(false);
  const busy = useRef(false);

  useEffect(() => {
    let on = true;
    const ask = async () => {
      if (document.visibilityState !== "visible") return;
      const res = await fetch("/api/status").catch(() => undefined);
      if (!on || !res?.ok) return;
      const next = (await res.json()) as SiteStatus;
      setStatus(next);
      if (next.level === "ok") setHelped(undefined);
    };
    void ask();
    const t = setInterval(() => void ask(), ASK_MS);
    const back = () => void ask();
    document.addEventListener("visibilitychange", back);
    return () => {
      on = false;
      clearInterval(t);
      document.removeEventListener("visibilitychange", back);
    };
  }, []);

  const can = !!status && !!network.friendbotUrl && canHelp(status);
  const help = useCallback(() => {
    if (!status || busy.current) return;
    busy.current = true;
    setHelping(true);
    void (async () => {
      try {
        const { standIn } = await import("@/lib/standin");
        const done = await standIn(network, deployment, status.accounts.late, localStorage);
        setHelped(done.prices + done.accounts > 0 ? saying(done) : "Somebody wrote them in the meantime: nothing was left to do.");
      } catch (e) {
        console.error("stand-in", e);
        setHelped("That did not work. Nothing was lost; try again in a minute.");
      } finally {
        busy.current = false;
        setHelping(false);
      }
    })();
  }, [status, network, deployment]);

  return <Ctx value={{ status, canHelp: can, help, helping, helped }}>{children}</Ctx>;
}

const some = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const saying = ({ prices, accounts }: { prices: number; accounts: number }) =>
  `This browser wrote ${[prices && some(prices, "price"), accounts && some(accounts, "account")].filter(Boolean).join(" and ")} on chain, with a key made for that and free test XLM.`;

/** The button that lets a visitor do the keeper's work: writing what is late is open to anybody, and comes out the same whoever does it. */
export function HelpButton({ className = "btn small" }: { className?: string }) {
  const { canHelp: can, help, helping } = useHealth();
  if (!can) return null;
  return (
    <button type="button" className={className} onClick={help} disabled={helping} title="With a new key and free test XLM, never one of yours">
      {helping ? "Writing…" : "Write it yourself"}
    </button>
  );
}

/** Says by itself, on every page, when something the site depends on does not work. */
export function HealthNotice() {
  const { status, helped } = useHealth();
  const bad = status?.warnings.filter((w) => w.level === "bad") ?? [];
  if (bad.length === 0 && !helped) return <div role="status" />;
  return (
    <div role="status" className="site-notice on-light">
      <div className="wrap">
        <p>
          {bad[0]?.text} {helped}{" "}
          <Link className="link" href="/status">
            {bad.length > 1 ? `${bad.length - 1} more` : "Details"}
          </Link>
        </p>
        <HelpButton />
      </div>
    </div>
  );
}

const WORD = { ok: "On time", soon: "On time", bad: "Something is late" } as const;

/** For the terminal's status bar: whether what moves by itself is on time. */
export function HealthLine() {
  const { status } = useHealth();
  if (!status) return null;
  const bad = status.warnings.find((w) => w.level === "bad");
  return (
    <Link href="/status" className={`health ${status.level}`} title={bad?.text ?? (status.price && `Last price: ${clock(status.price.last)}`)}>
      {WORD[status.level]}
    </Link>
  );
}
