# Solana Momentum Rotation

Entry for the make.fun bounty
[Solana 1H Bar Paper Sprint (Dec 22): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
(u-bryanphan-solana-1h-bar-paper-8d67937f).

A deterministic paper-trading bot speaking the bars-replay/v1 protocol
directly from `main.ts` (Node 22, standard library only). Every twelve hourly
bars it ranks FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF by
volatility-adjusted momentum (12-bar and 24-bar log returns), holds the
three strongest names at a weight that follows the trend's sign, cuts
positions down more than 4% against cost while their trend is negative,
and otherwise lets cash do the defensive work against the buy-and-hold
baseline.

![competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/ansyahh/solana-momentum-rotation-dec22/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/ansyahh/solana-momentum-rotation-dec22/reward.svg)

Built for [make.fun](https://make.fun). MIT licensed; see `LICENSE`.
