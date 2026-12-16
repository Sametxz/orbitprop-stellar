"use client";

import Link from "next/link";
import { useEffect } from "react";

/** Shown when a page cannot read the chain. */
export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => console.error(error), [error]);
  return (
    <section className="head on-dark">
      <div className="wrap">
        <h1>This page could not be read from the chain.</h1>
        <p className="lead">The network may be slow or down for a moment. Nothing has changed on your account.</p>
        <div className="row cta">
          <button type="button" className="btn" onClick={reset}>
            Try again
          </button>
          <Link className="link" href="/dashboard">
            Go to your challenges
          </Link>
        </div>
      </div>
    </section>
  );
}
