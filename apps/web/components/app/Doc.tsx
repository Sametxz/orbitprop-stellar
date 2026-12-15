import type { ReactNode } from "react";

/** A page of text: each part has its title on the left and its words on the right. */
export function Doc({ tone, children }: { tone: "light" | "night"; children: ReactNode }) {
  return (
    <div className={tone === "light" ? "block doc on-light" : "block doc on-dark"}>
      <div className="wrap">{children}</div>
    </div>
  );
}

export function Part({ title, id, children }: { title: string; id?: string; children: ReactNode }) {
  return (
    <section className="part" id={id}>
      <h2 className="t3">{title}</h2>
      <div>{children}</div>
    </section>
  );
}
