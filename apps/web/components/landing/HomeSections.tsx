// Two sections of the home page: the trading terminal of a real testnet account, after the
// hero, and how the platform differs from two firms that also use a chain, after the six questions.
// Their styles are in app/(home)/landing.css; the pictures are public/landing/desk.webp and
// desk-phone.webp, taken of that account on the day the caption gives.

/** The product itself: one picture of a real account, with the date it was taken. */
export function Desk({ day, sprint }: { day: string; sprint?: string }) {
  return (
    <section id="desk" className="on-dark">
      <div className="wrap">
        <div className="grid desk-top">
          <h2>Trade it like any other desk.</h2>
          <p>
            Candles, market, limit and stop orders, and at every moment how far you are from both loss limits. The contract keeps the account;
            the page only shows it.
          </p>
        </div>
        <figure>
          <picture>
            <source media="(max-width: 699px)" srcSet="/landing/desk-phone.webp" width={780} height={1560} />
            <img
              src="/landing/desk.webp"
              width={1600}
              height={1000}
              loading="lazy"
              decoding="async"
              alt="The trading page of a 10K challenge on real prices: a BTC candle chart with an open long, its stop loss, its take profit and both loss limits drawn as lines, the room left above each limit on top, and the open positions below."
            />
          </picture>
          <figcaption className="small soft">
            A 10K challenge in phase 1 on {day}, on real prices.{" "}
            {sprint && (
              <>
                <a href={sprint}>Sprint</a> has the same page with a new price every 10 seconds.
              </>
            )}
          </figcaption>
        </figure>
      </div>
    </section>
  );
}

/** Facts from the two firms' own pages. Read them again whenever the date below changes. */
const READ_ON = "17 December 2026";
const ROWS: [question: string, propr: string, hypernova: string, ours: string][] = [
  [
    "Where do my trades live?",
    "On its own system, as signals from a simulated account. It may copy one to Hyperliquid, where that copy is public.",
    "On its own system. The account’s rules, its equity when you are flat and each payout are written to Arbitrum.",
    "In the contract: every order, fill and balance.",
  ],
  [
    "Who says that I passed, or lost?",
    "Its own risk engine.",
    "Its own risk engine, which writes the result to the contract.",
    "The contract, from your orders and the prices.",
  ],
  [
    "Who can hold back a payout?",
    "The firm. Its terms call payouts discretionary, and it makes none before an identity check.",
    "The firm. Payouts are automatic after an identity check, but a risk or compliance check can hold one.",
    "Nobody at OrdealProp. You sign the claim and the contract pays.",
  ],
  [
    "What is there to pay me with?",
    "A public reserve for all traders together.",
    "A public reserve for all traders together.",
    "Your own maximum, set aside when you buy.",
  ],
];

export function Versus() {
  return (
    <section id="versus" className="on-light">
      <div className="wrap">
        <h2>How is this different from Propr and Hypernova?</h2>
        <p className="lead">
          Both show more than most firms do: public reserves, and every payout on chain. The difference is who keeps the account and decides.
        </p>
        <table className="versus" role="table">
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader">
                Question
              </th>
              <th scope="col" role="columnheader">
                Propr
              </th>
              <th scope="col" role="columnheader">
                Hypernova
              </th>
              <th scope="col" role="columnheader">
                OrdealProp
              </th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {ROWS.map(([question, propr, hypernova, ours]) => (
              <tr role="row" key={question}>
                <th scope="row" role="rowheader">
                  {question}
                </th>
                <td role="cell" data-who="Propr">
                  {propr}
                </td>
                <td role="cell" data-who="Hypernova">
                  {hypernova}
                </td>
                <td role="cell" data-who="OrdealProp">
                  <b>{ours}</b>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="grid ahead-of-us">
          <h3 className="t3">Where they are ahead</h3>
          <p>
            They pay real money, over 5 million dollars each by their own count, fill orders at live prices and list 100 markets and more. OrdealProp
            runs on a test network with four markets, an order on real prices takes 6 to 11 minutes to fill, and no outside firm has audited the
            contracts.
          </p>
        </div>
        <div className="grid ahead-of-us">
          <h3 className="t3">Others on a chain</h3>
          <p>
            Two open-source projects on test networks also let a contract judge the trader:{" "}
            <a href="https://github.com/NO7r34L/PropFund.eth">PropFund</a> on Base and <a href="https://github.com/Abhist17/mandate">Mandate</a> on
            Monad. PropFund fills an evaluation trade at the latest price already on chain; an order here waits for a price made after it. Mandate
            sells no challenge: it hands out other people’s capital under risk terms that anyone can enforce.
          </p>
        </div>
        <p className="small soft">
          Read on {READ_ON} on their own pages: Propr’s <a href="https://www.propr.xyz/rules">rules</a> and{" "}
          <a href="https://www.propr.xyz/funded-terms">funded terms</a>, Hypernova’s{" "}
          <a href="https://hypernova.xyz/docs/smart-contract">smart contract</a> and <a href="https://hypernova.xyz/docs/payouts">payouts</a> pages.
          PropFund’s and Mandate’s code and README were read on 18 December 2026. All of them can change; check them there.
        </p>
      </div>
    </section>
  );
}
