import type { ReactNode } from "react";

export interface Question {
  q: string;
  a: ReactNode;
  /** Also on the landing page. */
  top?: boolean;
}

/** One set of answers for the landing page and /faq. `venue` and `prices` link to the contracts. */
export function questions(links: { venue?: string; prices?: string; code: string }): Question[] {
  const { code } = links;
  const to = (href: string | undefined, text: string) => (href ? <a href={href}>{text}</a> : text);
  return [
    {
      top: true,
      q: "Is this real money?",
      a: `No. Trading is simulated, and fees and rewards are test ${code} on Stellar testnet. They have no monetary value.`,
    },
    {
      top: true,
      q: "What can the admin still do?",
      a: "The trading venue has no admin. The challenge program has one: it can add plans, stop selling one, and withdraw vault funds that are not reserved. It cannot touch a reserve or edit a plan that has been sold.",
    },
    {
      top: true,
      q: "Where do prices come from?",
      a: "Reflector, a public oracle on Stellar, every five minutes. Sprint uses a demo replay every 10 seconds and is marked as a demo.",
    },
    {
      top: true,
      q: "How can I check a verdict myself?",
      a: (
        <>
          An account’s orders are in the {to(links.venue, "trading venue")} and its prices in the {to(links.prices, "price adapter")}. Both are
          public. Replay them and you get the same verdict: <a href="/verify">the verify page</a> does it in your browser, and an agent can call{" "}
          <code>verify_account</code>.
        </>
      ),
    },
    {
      top: true,
      q: "What if I break a loss limit?",
      a: "The challenge ends, and your reserve returns to the vault. The daily limit is 5% below the balance you start the day with. The max-loss floor starts 10% below your starting balance, follows your highest balance up and stops at your starting balance.",
    },
    {
      top: true,
      q: "How do I get a reward?",
      a: (
        <>
          Once funded, you call <code>claim()</code> from your own wallet, and the contract pays 80% of your profit above the first 1%, from the
          reserve set aside at purchase. The first payout opens when the funded account is up 10%, because its max-loss floor has then reached your
          starting balance. Payouts are at least 7 days apart, the first one 7 days after funding.
        </>
      ),
    },
    {
      top: true,
      q: "Which wallets can I use?",
      a: "Varial (formerly Freighter), xBull, Albedo, Hana and Rabet, set to testnet. Or try it with a guest key: it is made and kept in your browser and gets free test XLM.",
    },
    {
      top: true,
      q: "What if OrbitProp’s servers stop?",
      a: "Anyone can advance an account with the public prices, and the result is the same whoever does it. This site does it for you when our keeper is late.",
    },
    {
      q: "Why does my order not fill at once?",
      a: "An order fills at the first price published after you placed it, so nobody can trade on a price they already know. Reflector publishes every five minutes and a price counts once it is final, two minutes later. A market order therefore fills two to seven minutes after you send it, or within about 20 seconds on Sprint.",
    },
    {
      q: "How do I pay in XLM?",
      a: `The checkout swaps your XLM to exactly the fee in test ${code} on Stellar’s built-in exchange, in one transaction. It shows the price first and never spends more than the limit it shows. Then you sign the purchase itself.`,
    },
    {
      q: "What do I sign?",
      a: "Buying, moving to the next phase and claiming each take one signature. Orders take one each, unless you turn on one-click trading: then a key in your browser may place and cancel orders on that one account for about a day. It can never move money.",
    },
    {
      q: "What does it cost besides the fee?",
      a: "Stellar’s network fees, paid in XLM. Buying a challenge costs about 2 test XLM because it opens an account on chain; an order costs a fraction of that. Each fill also costs 0.045% of its size, taken from the simulated balance.",
    },
    {
      q: "Is there a time limit?",
      a: "No. Take as long as you need for each phase. There is no minimum number of trading days either.",
    },
    {
      q: "Can I hold positions overnight or over a weekend?",
      a: "Yes. The daily limit starts again at 00:00 UTC from your balance then, so an open profit or loss counts against the new day’s limit.",
    },
    {
      q: "Why is my maximum reward capped?",
      a: "Because all of it is set aside when you buy. A firm that promises more than it holds can fail to pay; here the cap is what the contract already has for you.",
    },
    {
      q: "Can I get my fee back?",
      a: "No. The fee pays for the evaluation, whatever its result. It is test money with no value.",
    },
    {
      q: "What do you know about me?",
      a: (
        <>
          Your wallet address, which is public on Stellar, and nothing else. There are no accounts, no email and no tracking. See{" "}
          <a href="/privacy">privacy</a>.
        </>
      ),
    },
  ];
}
