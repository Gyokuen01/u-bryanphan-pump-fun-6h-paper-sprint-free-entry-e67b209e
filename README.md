# Launch sniper — Pump.fun 6H Paper Sprint

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Gyokuen01/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Gyokuen01/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on make.fun — template `pumpfun-replay` (`pumpfun-forward-6h`), ranked by net PnL on 10 SOL of paper money. Free entry; top 10 entries beating the hold-cash baseline share $2.00 USDC.

## Strategy: launch sniper

Buy a launch in its first few slots, only when the launch itself looks honest, then take profit fast or cut the loss and move on:

- **Entry (age ≤ 6 slots)** — real SOL 2–30 in the curve; creator's own buys in the create slot 0.2–1.0 SOL (skin in the game, not a bundle); at most 20 distinct non-creator buyers before entry; creator must not have sold before entry. Stake 0.3 SOL per coin (each buy still capped at 1% of the curve's real SOL by the harness).
- **Adds** — up to 2 adds of 0.3 SOL, at least 2 slots after the previous buy, only while the price holds at or above the last buy's decision price.
- **Exits** — take profit +40%, stop loss −20%, trailing stop 10% from the best value once +20% over cost, max hold 40 slots, exit at once if the creator sells while held. A coin is never re-entered after an exit.
- **Coverage guardrail** — tiny 0.01 SOL probes on relaxed-filter launches top the house's 20-coin minimum up if the rug filter ever leaves too few coins late in the run (after 70,000 slots, max 15 probes, never with adds).

Tuning evidence (kit simulator sweeps on the dev window; the score that counts is `grade-local`): +1.06 SOL over 99 coins, 4.2% max drawdown (halves −0.30 / +1.37; +0.66 without the single best coin). The unfiltered launch sniper scores −0.49, a 40-slot momentum bot −9.40, a reversion bot −3.97.

Everything is deterministic: decisions use only the events, marks and fills the harness delivers per batch (plus their slot numbers). No clock, no environment, no randomness. Paper money only — no real funds are traded.

## Layout

- `main.ts` — entrypoint: wires the harness shim to the strategy.
- `strategy.ts` — the launch sniper: per-launch tapes, rug filter, entries/adds, exits, probes.
- `vendor/makefun-bot.ts` — the kit's replay-v2 bot shim, copied byte-for-byte.
- `.makefun/owner.json` — claim file naming the payout wallet.

## Grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path to this repository> --driver process
node cli/makefun.mjs grade-local --kit . --bot <path to this repository> --driver process --stress 20
```

## License

MIT — see [LICENSE](LICENSE).
