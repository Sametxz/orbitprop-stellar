# Runs on testnet

What the scripts did on Stellar testnet, with the transaction of each step.
The contracts are the ones in [deployments/testnet.json](../deployments/testnet.json).
Public nodes forget a contract's events after about a week; the
transactions stay on Stellar Expert.

## From purchase to a payout: `pnpm showcase`

`pnpm showcase` takes a fresh key through phase 1, phase 2 and a funded
account to a claim. It trades with foresight: the demo oracle's series is
public by design, and the script recomputes it (after checking it against
the prices on chain). That is why Sprint is a demo: its payout cap (8 USDC)
is below its fee (10 USDC). Five of its minutes are the plan's wait between
payouts; the rest depends on where the series is.

One `pnpm showcase` run (17 Dec 2026) took a fresh key from purchase to a
payout in **9 min 14 s**. It is [challenge 3](https://ordealprop.vercel.app/account/3), and
each stage ran on an account of its own in the venue (3, 5 and 6):

| Stage | Reached after | On chain |
|---|---|---|
| Bought with XLM swapped to USDC | 0:15 | swap [`7b18d81e44…`](https://stellar.expert/explorer/testnet/tx/7b18d81e44d80ab77f469bf066d4eb0207184f49e2c900e4475b2a745434b117), join [`f348e3ec41…`](https://stellar.expert/explorer/testnet/tx/f348e3ec41528437837dc802ed72b4d6db927ea19bdc5b215502fddd45bd77b2) |
| Phase 1 passed (+0.5 %) | 3:00 | open [`ed0cde7845…`](https://stellar.expert/explorer/testnet/tx/ed0cde784542e974708b507670d2f08c1431489894a178e7f625a95c780ddd3d), close [`358a7b1e52…`](https://stellar.expert/explorer/testnet/tx/358a7b1e52b63196638114ab6c839eee91b69d03a202365aa20be5dc0c575400), progress [`f35901b3a0…`](https://stellar.expert/explorer/testnet/tx/f35901b3a0432756eee9481612dc52fdd70d0d4a9314c0ec9529cc4cda9bd1a3) |
| Phase 2 passed (+1 %), funded | 4:10 | open [`790544aa7b…`](https://stellar.expert/explorer/testnet/tx/790544aa7b228ebd452f28bf0683c6b4f273e3a40c3ff212f8f33ba1c9c8954a), close [`08a4f97c12…`](https://stellar.expert/explorer/testnet/tx/08a4f97c1238724a4525ea4fbc0dac621da50af1dde2d74137dc430156b8c15c), progress [`f3797dc357…`](https://stellar.expert/explorer/testnet/tx/f3797dc3575b4b5bd20b0962a790e3caa7abc915eefabf5580093b50b7d72db3) |
| 8 USDC paid from the vault | 9:14 | open [`ac25b87316…`](https://stellar.expert/explorer/testnet/tx/ac25b873161017d64a964598475aafbf1ba7e6808f3d293fb1962d5a0148c689), close [`1082c604ea…`](https://stellar.expert/explorer/testnet/tx/1082c604ea6a5f65517f10439b9942523a77ed3146f5a502e2dbdbb535074217), claim [`f53ae7d86c…`](https://stellar.expert/explorer/testnet/tx/f53ae7d86cac4f502e4a1f20fe414a523b055bdb6f644a08a3ee77264b3e50f7) |

The SDK verifier finds all three accounts clean. A run can take a few minutes
more or less: five minutes are the plan's wait before a payout, and the rest
depends on where the demo series is. The latest one, on 26 Dec 2026
([challenge 103](https://ordealprop.vercel.app/account/103)), took 8 min 4 s:
join [`2ef04792ed…`](https://stellar.expert/explorer/testnet/tx/2ef04792edc042efeb7f9cb31d11f5119ae15584dabba6919a02ae1ff92ef6ac),
claim [`7fadb38d82…`](https://stellar.expert/explorer/testnet/tx/7fadb38d82984b0c130994533f7f77a68de0cae2202fa5486cee14cf3971e1c7).

## One loop: `pnpm demo`

`pnpm demo` buys a challenge, opens a market order, sets a stop loss and
take profit, rests a limit order and cancels it, closes, and evaluates the
challenge. It prints a Stellar Expert link for every transaction. The
hosted keeper writes the fills; if it is late, the script advances the
account itself (anyone may).

One `pnpm demo` run (17 Dec 2026):
- join (fee 10 USDC, 8 USDC reserved for payouts): [`1663d15564…`](https://stellar.expert/explorer/testnet/tx/1663d1556448fd552ebb0d40c4b9adea205d463ca6c15846d9544963444a7930)
- market order: [`646def7ee3…`](https://stellar.expert/explorer/testnet/tx/646def7ee38da0c3ed24443d84977e7fb40b0b2ff2ad359f2b3404f92815b1ef), filled by the keeper: [`cae5097c3f…`](https://stellar.expert/explorer/testnet/tx/cae5097c3f14d5bddfdb08f0a23e605aca3b6beb1fc532d9e979bdfba85a35ee)
- stop loss and take profit: [`6690ed1cae…`](https://stellar.expert/explorer/testnet/tx/6690ed1caea10b0a9721a5713b3765beca23e371ef1974631f6c059c68c524d2)
- limit order, then its cancel: [`7c1e3287b0…`](https://stellar.expert/explorer/testnet/tx/7c1e3287b06efc2684b90bdac8e8ecd17f50fdac7dea35496e02aaa6e3b3050e), [`d30da14ffd…`](https://stellar.expert/explorer/testnet/tx/d30da14ffd3d6230fe3cf48a244e2d0576d4045b423ecc523bd202b5aadb9362)
- close: [`3631fb341e…`](https://stellar.expert/explorer/testnet/tx/3631fb341ed004c31d801fa15c7625ff51621806e21d46860426f4887c95083a), filled by the keeper: [`63fce3d633…`](https://stellar.expert/explorer/testnet/tx/63fce3d633323ed74923524f26302ecc713bcd0ce6ffad3007e8425ab2a6ed1a)

## On real prices: `pnpm demo -- --10k`

With `--10k` it also trades a 10K plan on real prices. On 17 Dec 2026 a
market order placed at 12:30:44 UTC ([`f9b313b81a…`](https://stellar.expert/explorer/testnet/tx/f9b313b81a39540c75b739c357096b6b85fcb543904492737a2408b9fbe85dc6)) got
the BTC price of 12:35, which was final at 12:41:00; the keeper wrote the
fill at 12:41:09 ([`3f014c12b8…`](https://stellar.expert/explorer/testnet/tx/3f014c12b8ec0f9c8f1fd94d5aa2ca61d9f233e3fac759183ea9c6e20c42a0cb)). The close took as long
([`31d17d2770…`](https://stellar.expert/explorer/testnet/tx/31d17d27709f4dad9a0cdd53958bde622a974fdc8fdb33bb2f81cd185de30210), [`c0fbbaea6f…`](https://stellar.expert/explorer/testnet/tx/c0fbbaea6facbd073e1145ce56c39f4f3b1b40f334dea6c78e5ba6d8e72d617e)).
Both prices are the ones in Reflector's contract, to the last digit.

## Every kind of order: `pnpm orders`

`pnpm orders` makes every kind of order happen on two Sprint challenges,
at prices it knows the public demo series will reach a minute or two
later. It plays both accounts a second time by the rules as written down
in `scripts/lib/rules.mjs`, from nothing but its own requests and the
series, and stops if the venue, the SDK's trade history or its verifier
says anything else, down to the last unit.

One `pnpm orders` run (18 Dec 2026, 7.6 min) traded
[challenge 37](https://ordealprop.vercel.app/account/37) and
[challenge 38](https://ordealprop.vercel.app/account/38) with a fresh key and
made 54 comparisons with no difference. The links are the orders; the
keeper's advances wrote their fills.
- a limit short of ETH at 3051 ([`1ba2bb14e7…`](https://stellar.expert/explorer/testnet/tx/1ba2bb14e77bd9ba8b972fdaf1ec6df682608646c9824003eea42492a2647577)) filled at exactly 3051 with the market at 3052.05, and its take profit, set while it waited ([`6f300b071c…`](https://stellar.expert/explorer/testnet/tx/6f300b071c48c89a936546079f3d3ec64ca6049625ea116321f44a35f7990a30)), at exactly 3046
- a stop long of XLM at 0.2036 ([`73fa820dd3…`](https://stellar.expert/explorer/testnet/tx/73fa820dd30694b3d4c60aa1f146e9c95ae0c470eec1ed7b9f666836bf57ab11)), reached by 0.203739, filled at the price after it, 0.203565
- a long and a short of BTC at once ([`9684f736b4…`](https://stellar.expert/explorer/testnet/tx/9684f736b4ef01cfdde70537fffa7de9065f8a89676b06c677a290a5b5e3b751), [`894c21e043…`](https://stellar.expert/explorer/testnet/tx/894c21e043367c8d0621f4989db7f0333fa167e0564d405dde8dbf51791d92b0)); one price reached the short's take profit and the long's stop loss, both at 99688 ([`51c5b12538…`](https://stellar.expert/explorer/testnet/tx/51c5b125386f77065ed42bfdfca3944c042ba884949d0a5b4bcd643008c512bc), [`7c2100e85a…`](https://stellar.expert/explorer/testnet/tx/7c2100e85af0406fa5e3bf656e5a7ca19efd2b7228d7026ac60722607e974547)): the take profit filled at 99688, the stop loss at the price after it, 99558.37
- with five slots taken, three of them by waiting entries, a sixth entry failed on chain with `SlotsFull` ([`ca3356d90a…`](https://stellar.expert/explorer/testnet/tx/ca3356d90aef8172a05db2993d5478de71630f09fb9524f4d8a0fa087c8a8d36))
- a waiting limit cancelled ([`e9fd4ea895…`](https://stellar.expert/explorer/testnet/tx/e9fd4ea8957f74d7623aaea2d0a72a871b9ff9476efb018dca828821cb45eafb)), and a market order larger than the free margin allowed, cancelled at its tick ([`be69c315c4…`](https://stellar.expert/explorer/testnet/tx/be69c315c441656543c84bc6e5abcda4d0e6eeb288d8a64e5716f59c3366fa36))
- exits set ([`5f466f52dd…`](https://stellar.expert/explorer/testnet/tx/5f466f52dd35854f02b39c292567c228396493461c5a1c662b809285779b5f4a)), replaced ([`8d760c7b80…`](https://stellar.expert/explorer/testnet/tx/8d760c7b802598c82b2b1c385cb3fa698ca9fbe08e5ff9804f717653604f5c94)) and taken back ([`7cde208aaa…`](https://stellar.expert/explorer/testnet/tx/7cde208aaaadb69fc07ecbb7f993c3fee86dd2070d4d2802ce4d574f2bc09a11)), then a close at market ([`51477487df…`](https://stellar.expert/explorer/testnet/tx/51477487dfcb638e2d8d948fb67d50b789ca409f28aabc42828fd7402332c9d0))
- a stop short of BTC at 99365 ([`1b6a6e9cdf…`](https://stellar.expert/explorer/testnet/tx/1b6a6e9cdfad79e1aaef68b75016594f1dd17b405327c2538502c7bd86a2d048)) that opened at 99195.85, past its own take profit at 99280 ([`c377396167…`](https://stellar.expert/explorer/testnet/tx/c377396167cd6b701c9711034e23fecc87685fb9c4aae354c2911e6ece028b4d)), and was closed by it at once, at 99280
- on challenge 38, a losing long of BTC ([`388b174e3d…`](https://stellar.expert/explorer/testnet/tx/388b174e3d88c247fa4769b310f898a45865c74614d60ad6730d463dd84deffa)) took the equity below the max-loss floor of 980, to 977.66: the account ended, its position closed and its waiting order ([`021548a990…`](https://stellar.expert/explorer/testnet/tx/021548a99018d6c4bd71a9e750882a85527d907be7e64313a425dbf335b53375)) and exits ([`de86d6def9…`](https://stellar.expert/explorer/testnet/tx/de86d6def94c295cb157bfe4d200f4f4e298bca5e4b7e155d9b46e7f4946897d)) cancelled; an order after that was refused (`NotActive`), and `release` ([`979b478301…`](https://stellar.expert/explorer/testnet/tx/979b478301f67d6939d20adc44a8d26c81a142bb2c9f24ba0fda712a29869bb8)) recorded the end and put the 8 USDC reserve back in the vault

For both challenges the SDK's trade history, statistics, equity curve and
verifier agree with the venue.

## What must not work: `pnpm proofs`

`pnpm proofs` (17 Dec 2026) tries what should not work, with fresh keys,
and puts each refusal on chain as a failed transaction; `/verify` lists them
and re-checks their status:
- an order placed at 12:09:54 could not use the 12:09:50 price; it filled at
  the next tick's price: [`c08e538a5b…`](https://stellar.expert/explorer/testnet/tx/c08e538a5b2c5eeaa7b4d7e4c674d55a12d95c27c7f5cd3524cc4b403465eecb)
- a stranger may advance the account ([`9df1ed9add…`](https://stellar.expert/explorer/testnet/tx/9df1ed9addf6083a7ef9f7396fcfeb0e5db41ea65b626940affccdce1839b27d)) but not cancel
  its order: refused with `NotOwner`, [`e5d4ba3eca…`](https://stellar.expert/explorer/testnet/tx/e5d4ba3eca8fead88bdbe5bb69f10656bcde473038b3fd90acf7a4e3095b04ea)
- an AI agent's delegate key places orders ([`60b2d2f0bf…`](https://stellar.expert/explorer/testnet/tx/60b2d2f0bf66557e566b1f74ff02060f999a119ac14965b3e8b370b63043366e)) but cannot
  extend its own access: refused for want of the trader's signature, [`ccbf72de05…`](https://stellar.expert/explorer/testnet/tx/ccbf72de056a8919f1270e24d3950639a23b4282090b19ebf73631cc9293d958)
- the program's admin cannot withdraw funds reserved for payouts: refused
  with `InsufficientFree`, [`20ac12aa9a…`](https://stellar.expert/explorer/testnet/tx/20ac12aa9ad92af38677c6b71a89dd818eb813f551132887929660873a3599cd)

The last one needs the deployer's key: in a clone the script skips it and
leaves the recorded proofs as they are.

The ledger records only that a refused call failed; the error code is in
each transaction's diagnostic events, and the script checks it there before
recording a proof.

## Five traders at once: `pnpm crowd`

`pnpm crowd` runs five traders at once, each with a fresh friendbot key:
two Sprints from purchase to a claimed payout, one lost in phase 1 and
one in phase 2 by the max-loss floor, and a 10K on Reflector's prices
traded by its owner and by an agent's key until that key is revoked. On
the way it sends what the contracts must refuse (a next stage before the
target or with a position open, a claim before the floor locks, before
the gap and past the lifetime cap, a stranger's or the agent's claim,
an order after the end) and checks every account with the SDK's
verifier. On 18 Dec 2026 two runs (13 and 30 min) bought 8 challenges,
paid 2 rewards of 8 test USDC (each the Sprint's whole cap), ended 3
challenges, saw 21 refusals, each with the error the rules name, and the
verifier agreed on all 13 accounts. Sprint orders showed as filled 5 to
11 s after they landed; on 10K, 515 and 551 s, as its 5-minute prices
and their 6-minute lag make them.
