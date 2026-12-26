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
      a: "The trading venue has no admin. The challenge program has one: it can add plans, stop selling one, and withdraw vault funds that are not reserved, fees included. It cannot edit a plan or withdraw a reserve.",
    },
    {
      top: true,
      q: "Where do prices come from?",
      a: "Reflector, a public oracle on Stellar, every five minutes. Sprint, the demo, uses made-up prices instead, one every 10 seconds. They are public in advance, so Sprint’s maximum reward is below its fee.",
    },
    {
      top: true,
      q: "How can I check a verdict myself?",
      a: (
        <>
          An account’s orders are in the {to(links.venue, "trading venue")} and its prices in the {to(links.prices, "price adapter")}. Both are
          public. <a href="/verify">The verify page</a> replays an account from them in your browser, and an agent can do the same with{" "}
          <code>verify_account</code>. It checks every order and fill, the balance, the margin and both loss limits at every price, so whether the
          account ended when it should and not before. Public nodes forget events after about a week. Older ones come from a copy we keep, and each is
          compared with the hash that the ledger holds of every transaction, so you do not have to trust the copy.
        </>
      ),
    },
    {
      top: true,
      q: "What if I break a loss limit?",
      a: "The challenge ends, and what is left of your reserve returns to the vault. Profit you have not claimed is lost; rewards already paid stay yours. On the 10K to 100K plans the daily limit is 5% below the balance you start the day with, and the max-loss floor starts 10% below your starting balance, follows your highest balance up and stops at your starting balance.",
    },
    {
      top: true,
      q: "How do I get a reward?",
      a: (
        <>
          Once funded, you call <code>claim()</code> from your own wallet. On the 10K to 100K plans it pays 80% of your simulated profit above the first
          1%, up to your plan’s maximum in total: 800 on a 10K account, reached at +11%. The money comes from the reserve set aside at purchase.
          Payouts open once the closed balance has reached +10%, because the max-loss floor has then reached your starting balance. They are at
          least 7 days apart, the first one 7 days after funding.
        </>
      ),
    },
    {
      top: true,
      q: "Which wallets can I use?",
      a: "Varial (formerly Freighter), xBull, Albedo, Hana and Rabet, set to testnet. Or use a guest key, which is made and kept in your browser and gets free test XLM. We have tested the other wallets only with stand-ins that answer as they do, not with the wallets themselves.",
    },
    {
      top: true,
      q: "What if OrdealProp’s servers stop?",
      a: "Anyone can advance an account with the public prices, and the result is the same whoever does it. When our keeper is late, this site does it for your own account if you use a guest or one-click key, and offers a button with another wallet. A price that nobody stores within about a day is skipped, the same for every account.",
    },
    {
      q: "Why does my order not fill at once?",
      a: "An order fills at the first price timed after it. Reflector has one every five minutes: the average of the trades in the five minutes from its time on, so no trade made before your order is in it, and nobody can know it in advance. It counts once it is final, a minute after those five. You therefore learn a market order’s fill 6 to 11 minutes after you send it, or within about 20 seconds on Sprint. A stop loss sent with it already counts at the price it fills at. Filling at the last price on chain would be faster and unfair: that price can be old, and whoever watches an exchange sees by how much. We replayed eleven days of Chainlink’s prices on Stellar testnet, up to 16 December 2026: a simple bot that was filled at once won 88% of its trades and passed both phases in 92% of its attempts.",
    },
    {
      q: "Why does a stop fill at the price after the one that reached it?",
      a: "Because a price here is an average of five minutes of trades. When it says that your stop was reached, the market has on average gone further already, so a fill at that price would be better than anyone could get. In our tests a bot that did nothing but place stops around a price moving at random earned more than its fees that way. So no order here is picked by the price it gets: a stop that is reached becomes a market order, and the price after that fills it. A limit order and a take profit fill at your own price, never at a better one.",
    },
    {
      q: "What if the prices stop?",
      a: "Orders in that market wait, and an open position counts at the last price there was, so missing prices alone cannot end a challenge. Once a market has had no price for a day you can close a position there at the last one. If Reflector stopped for good, challenges on its prices could not go on, and no fee is returned.",
    },
    {
      q: "How do I pay in XLM?",
      a: `The checkout swaps your XLM to exactly the fee in test ${code} on Stellar’s built-in exchange, in one transaction. It shows the price first and never spends more than the limit it shows. Then you sign the purchase itself.`,
    },
    {
      q: "Can an AI agent trade for me?",
      a: "Yes. On your account’s page you can give an agent’s key access for up to 30 days. It can place and cancel orders on that one account, so it can also lose the challenge. It cannot claim, move funds or extend its own access, and you can remove it at any time.",
    },
    {
      q: "What do I sign?",
      a: "Buying, moving to the next phase and claiming each take one signature, and paying in XLM takes one more for the swap. An order takes one, and a stop loss or take profit on it can take a second. With one-click trading a key in your browser signs the orders on that one account for about a day; it can never move money. A guest key signs by itself: what you press, and price updates for your account when our keeper is late.",
    },
    {
      q: "What does it cost besides the fee?",
      a: "Stellar’s network fees, paid in XLM. Buying a challenge costs about 3 test XLM because it opens an account on chain, moving to the next phase about 2, and an order about a third of one. Each fill also costs 0.045% of its size, taken from the simulated balance.",
    },
    {
      q: "Is there a time limit?",
      a: "Not for reaching a target, and there is no minimum number of trading days. But an account on which you place or cancel no order for 30 days, or 7 on Sprint, ends, so that no reserve is held for a challenge nobody uses. Your account’s page warns you in time.",
    },
    {
      q: "Can I hold positions overnight or over a weekend?",
      a: "Yes. The daily limit starts again at 00:00 UTC from your balance then, so an open loss at midnight counts against the new day’s limit and an open profit adds room.",
    },
    {
      q: "Why is my maximum reward capped?",
      a: "Because all of it is set aside when you buy. A firm that promises more than it holds can fail to pay; here the cap is what the contract already has for you.",
    },
    {
      q: "Could somebody get paid by luck?",
      a: "Yes, and on today’s plans it would even pay on average. We modelled traders with no skill, on prices that move at random: trading patiently without leverage, about 16 in 100 reach the whole reward, so a 10K challenge with a fee of 99 pays back about 126. Your own reward is safe either way, because it is set aside when you buy; the loss would be the seller’s. That is fine for test money. With real money, fees would have to be higher or rewards lower until luck no longer pays. The script is scripts/odds.mjs in our repository.",
    },
    {
      q: "Can I get my fee back?",
      a: "No. The fee pays for the evaluation, whatever its result. It is test money with no value.",
    },
    {
      q: "What do you know about me?",
      a: (
        <>
          Your wallet address, which is public on Stellar. There are no accounts, no email and no tracking; our host sees your IP address, as any
          website’s does. See{" "}
          <a href="/privacy">privacy</a>.
        </>
      ),
    },
  ];
}
