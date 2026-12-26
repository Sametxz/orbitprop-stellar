import type { ReactNode } from "react";
import { explorer } from "@/lib/explorer";
import type { Network } from "@ordealprop/sdk";

/** The band at the top of a page: its title, and one sentence on what it is for. */
export function Head({ title, children, slim }: { title: ReactNode; children?: ReactNode; slim?: boolean }) {
  return (
    <section className={slim ? "head slim on-dark" : "head on-dark"}>
      <div className="wrap">
        <h1>{title}</h1>
        {children}
      </div>
    </section>
  );
}

export function Section({ tone, title, id, children }: { tone: "light" | "night"; title?: ReactNode; id?: string; children: ReactNode }) {
  return (
    <section id={id} className={tone === "light" ? "block on-light" : "block on-dark"}>
      <div className="wrap">
        {title && <h2>{title}</h2>}
        {children}
      </div>
    </section>
  );
}

/** A transaction, with its page on the explorer when the network has one. */
export function TxLink({ network, hash, children }: { network: Network; hash: string; children?: ReactNode }) {
  const href = explorer(network, "tx", hash);
  const text = children ?? `${hash.slice(0, 6)}…${hash.slice(-6)}`;
  return href ? (
    <a className={children ? "link" : "mono"} href={href}>
      {text}
    </a>
  ) : (
    <span className="mono">{children ? `${hash.slice(0, 6)}…${hash.slice(-6)}` : text}</span>
  );
}

/** A labelled figure. */
export function Figure({ label, children, hint, tone }: { label: ReactNode; children: ReactNode; hint?: ReactNode; tone?: "bad" | "up" | "down" }) {
  return (
    <div className={tone ? `figure ${tone}` : "figure"}>
      <dt>{label}</dt>
      <dd>
        <b>{children}</b>
        {hint && <span>{hint}</span>}
      </dd>
    </div>
  );
}
