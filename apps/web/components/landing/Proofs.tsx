import type { ReactNode } from "react";

/** A transaction from scripts/proofs.mjs that this section draws. */
export interface Attempt {
  id: string;
  tx: string;
  href?: string;
}

interface Drawn {
  title: string;
  note?: string;
  /** What the contract answered; none if the call was allowed. */
  error?: string;
  rowId?: string;
  drawId?: string;
  drawing: ReactNode;
}

const trader = <circle cx="16" cy="86" r="6" fill="#F6F1EA" />;

/** By attempt id in deployments/testnet-proofs.json, in the order shown. */
const DRAWN: Record<string, Drawn> = {
  "admin-reserved": {
    title: "The program’s admin tries to withdraw more than the vault’s free funds.",
    note: "The rest is reserved for traders.",
    error: "Error(Contract, #6) InsufficientFree",
    drawId: "draw1",
    drawing: (
      <>
        <svg className="n" viewBox="0 0 370 130" preserveAspectRatio="xMaxYMid meet">
          <g className="disc">
            <circle cx="370" cy="65" r="96" fill="#0B1517" />
            <path className="limb" d="M370-31A96 96 0 0 0 370 161" />
          </g>
          <path className="l bend" d="M10 108C110 108 186 104 246 84C270 76 270 54 246 48C200 36 150 28 110 26" />
          <circle cx="10" cy="108" r="6" fill="#F6F1EA" />
        </svg>
        <svg className="w" viewBox="0 0 427 110">
          <g className="disc">
            <circle cx="483" cy="55" r="150" fill="#0B1517" />
            <path className="limb" d="M483-95A150 150 0 0 0 483 205" />
          </g>
          <path className="l bend" d="M16 92C130 92 246 88 306 70C330 62 330 46 306 40C270 30 200 20 130 18" />
          <circle cx="16" cy="92" r="6" fill="#F6F1EA" />
        </svg>
      </>
    ),
  },
  "stranger-cancel": {
    title: "A stranger tries to cancel a trader’s order.",
    error: "Error(Contract, #3) NotOwner",
    drawing: (
      <>
        <svg viewBox="0 0 427 110">
          <circle cx="379.5" cy="55" r="46" className="l" />
          <circle cx="379.5" cy="55" r="20" fill="#D9C071" />
          <path className="l" d="M16 86C130 86 200 55 324 55M324 44V66" />
          {trader}
        </svg>
        <canvas id="owned" />
      </>
    ),
  },
  "delegate-takeover": {
    title: "An agent key tries to extend its own access in the trader’s name.",
    error: "Error(Auth, InvalidAction)",
    rowId: "proof-agent",
    drawing: (
      <svg viewBox="0 0 427 110">
        <path d="M16 100A270 270 0 0 1 426 100" fill="none" stroke="#B9C6C6" strokeWidth="1.5" strokeDasharray="1.5 8" strokeLinecap="round" />
        <path className="l" d="M16 100A270 270 0 0 1 343.6 35.4" />
        <path className="l" d="M353.1 16.8L334.1 54.1" />
        <circle cx="16" cy="100" r="6" fill="#F6F1EA" />
      </svg>
    ),
  },
  "stranger-advance": {
    title: "A stranger advances someone else’s account.",
    note: "Anyone may do this. The result is the same whoever calls.",
    drawId: "draw4",
    drawing: (
      <>
        <span className="caller">called by the trader</span>
        <span className="caller">called by a stranger</span>
        <svg viewBox="0 0 427 110" aria-hidden="true">
          <path className="l" d="M16 35C150 35 250 55 418 55M16 75C150 75 250 55 418 55" />
          <circle cx="16" cy="35" r="6" fill="#F6F1EA" />
          <circle cx="16" cy="75" r="6" fill="#F6F1EA" />
          <circle cx="418" cy="55" r="9" fill="#EBE08A" />
        </svg>
      </>
    ),
  },
};

export const DRAWN_PROOFS = Object.keys(DRAWN);

export function Proofs({ day, attempts }: { day: string; attempts: Attempt[] }) {
  return (
    <section id="proofs" className="on-dark">
      <div className="wrap">
        <h2>We tried to cheat it. Check the attempts.</h2>
        <p className="lead">Four transactions sent to the live testnet contracts on {day}. Three were refused.</p>
        <div className="log" id="log">
          {attempts.map((a) => {
            const { title, note, error, rowId, drawId, drawing } = DRAWN[a.id]!;
            return (
              <div className="row grid" key={a.id} id={rowId}>
                <p className={error ? "verdict" : "verdict ok"}>{error ? "REFUSED" : "ALLOWED"}</p>
                <div className="what">
                  <h3 className="t3">{title}</h3>
                  {note && <p>{note}</p>}
                  {error && (
                    <div className="meta">
                      <span className="mono">{error}</span>
                    </div>
                  )}
                  <div className="meta">
                    {a.href && (
                      <a className="link" href={a.href}>
                        View the transaction
                      </a>
                    )}
                    <span className="mono">
                      {a.tx.slice(0, 6)}…{a.tx.slice(-6)}
                    </span>
                  </div>
                </div>
                <div className="draw" id={drawId} aria-hidden={error ? true : undefined}>
                  {drawing}
                </div>
              </div>
            );
          })}
        </div>
        <p className="close-note">
          You can test the idea on this page. The moons at the top are computed from the clock, not recorded: open the page in two windows of the
          same size and they match. An account’s verdict is computed the same way, from orders and prices.
        </p>
      </div>
    </section>
  );
}
