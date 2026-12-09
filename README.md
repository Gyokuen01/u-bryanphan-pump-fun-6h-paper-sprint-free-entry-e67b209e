# Flow-scalper — Pump.fun 6H Paper Sprint

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Gyokuen01/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Gyokuen01/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

Deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on make.fun — template `pumpfun-replay` (`pumpfun-forward-6h`), ranked by net PnL on 10 SOL of paper money. Free entry; top 10 entries beating the hold-cash baseline share $2.00 USDC.

## Strategy: flow-scalper

Buy only when fresh money is actually flowing into a young bonding curve:

- **Breakout entry** — over a 40-slot window: at least 14 distinct buyers, net inflow ≥ 0.5 SOL, price up ≥ 4% and holding within 3% of the window high, top buyer ≤ 50% of buy flow, creator never sold. Coin age 30–900 slots, real SOL 5–40.
- **Recovery entry** — after a dump of ≥ 30% from the early high, buy the reclaim of ≥ 20% from the dip low with fresh flow (≥ 8 buyers, ≥ 0.2 SOL inflow).
- **Sizing** — first buy 0.2 SOL, pyramid +0.4 SOL per add (price rising + flow continuing) up to 1.0 SOL per coin.
- **Exits** — hard stop −10%, trailing stop 35% from peak (armed at +10%), no fixed take-profit so runners can run, max hold 1200 slots, max 2 entries per coin, 300-slot cooldown after a full exit.
- **Coverage guardrail** — tiny 0.01 SOL probes on fresh positive-flow coins keep the house's 20-coin round-trip minimum in reach when breakouts are scarce.

Everything is deterministic: decisions use only the events, marks and fills the harness delivers per batch (plus their slot numbers). No clock, no environment, no randomness. Paper money only — no real funds are traded.

## Layout

- `main.ts` — entrypoint: wires the harness shim to the strategy.
- `strategy.ts` — the flow-scalper: per-coin books, entry/exit rules, probes.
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
