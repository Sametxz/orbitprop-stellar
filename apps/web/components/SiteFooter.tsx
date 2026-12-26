export interface FooterContract {
  label: string;
  id: string;
  href?: string;
}

export function SiteFooter({ network, contracts }: { network: string; contracts: FooterContract[] }) {
  return (
    <footer className="on-dark">
      <div className="wrap">
        <h2 className="t3" id="contracts">
          Contracts on {network === "testnet" ? "Stellar testnet" : `the ${network} network`}
        </h2>
        <dl>
          {contracts.map((c) => (
            <div key={c.label}>
              <dt>{c.label}</dt>
              <dd className="mono">{c.href ? <a href={c.href}>{c.id}</a> : c.id}</dd>
            </div>
          ))}
        </dl>
        <nav className="foot-links" aria-label="More pages">
          <a href="/rules">Rules</a>
          <a href="/verify">Verify an account</a>
          <a href="/status">Status</a>
          <a href="/terms">Terms</a>
          <a href="/risk">Risk notice</a>
          <a href="/privacy">Privacy</a>
        </nav>
        <p>
          OrdealProp is an evaluation of simulated trading on Stellar testnet. It is not a broker, takes no deposits and manages no funds. Test
          assets have no value. Rewards are paid by contract from a reserve set aside at purchase. OrdealProp is not affiliated with the Stellar
          Development Foundation, Circle or Reflector.
        </p>
      </div>
    </footer>
  );
}
