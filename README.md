# Runner — pump.fun 6H paper trading bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ArtoClank/pumpfun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ArtoClank/pumpfun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on [make.fun](https://make.fun). It trades 10 SOL of paper money on a live 6-hour replay of pump.fun bonding-curve events, ranked by net PnL. Paper money only — no real funds are traded.

## Strategy

Early-entry momentum with pyramiding and a trailing stop (`strategy.ts`):

- **Enter only on confirmed strength.** A coin becomes a candidate when its curve holds at least 20 SOL of real money, its price is at least 30% above its create price, net SOL is flowing in, at least 10 distinct non-creator wallets are buying, and the creator bought at most 1 SOL at launch and has not sold since. On the dev window this filter is the difference between losing and winning: coins entered at real SOL ≥ 15 with ≥ 10 buyers win 55% of the time; looser entries win ~20%.
- **Pyramid by the reserve cap.** Every reply's buys on one mint are capped at 1% of the curve's real SOL reserve, and real SOL starts at 0 — so the bot buys a small 0.05 SOL starter, then adds 0.05 SOL at a time while the price keeps stepping up and the reserve grows, up to 0.30 SOL per coin. A coin that never attracts money never gets size; a runner accumulates size exactly while it is running.
- **Exit fast.** Take profit at +20%, hard stop at −15%, a 25% trailing stop once up 5%, and a 100-slot (~40 s) time limit. No fixed take-profit beyond +20%: runners are allowed to run to curve completion, where the harness closes them at final reserves.
- **Risk caps.** At most 5 open positions, at most 0.30 SOL per coin, at most 2 SOL deployed at once, so even a stretch where every held coin goes to zero costs ~20% of capital, far under the 50% drawdown guardrail. Local max drawdown is ~2%.
- **Guardrail pacing.** If filled trades or distinct coins lag the pace needed for the 20-coin / 0.01-SOL round-trip minimum, the bot opens tiny 0.01 SOL probe round trips on liquid coins until it is back on pace (front-loaded: full pace target within the first 2 hours of the window).

Fully deterministic: no clock, no randomness, no I/O — a pure function of the batches the harness sends, so the two graded executions produce byte-identical action logs.

## Why this shape

A pump.fun curve is a constant-product AMM (price = virtual SOL / virtual tokens); price only rises while net SOL flows in. On the kit's dev window ~65% of coins peak at least +10% above create, ~25% reach +100%, ~4% reach +1000% — but almost all bleed back to near zero. The house pilots all lose on that window (momentum −9.6 SOL, reversion −3.9 SOL, sniper −0.49 SOL) because they buy too late, too big, or hold too long. This bot's edge is selectivity plus speed: small starters, size only into confirmed runners, out on the first real reversal.

Fees are 1.25% of size per side plus 105k lamports per order, so a round trip costs ~2.5% of stake plus two tx fees — entries have to clear that bar, which is why the inflow/buyer filters matter.

## Local grade (kit grader, process driver — no Docker on this machine)

Dev window (44.7h, the kit's frozen sample), graded 2026-12-08:

- **Runner: +0.115 SOL net PnL** (return +1.15%, Sharpe 0.08, max drawdown 2.3%), 407 fills, 89 coins, 126 round trips, 34.9% win rate. 90% bootstrap interval [−0.39, +0.66] SOL.
- 6h slices of the dev window (the final window is 6h): mean ≈ +0.001 SOL per slice, range −0.085…+0.202 — a single 6h draw is noisy, but the bot is positive on the full window, positive on 3 fail-key draws (worst +0.034), and positive without its single best trip.
- House baselines on the same window: hold-cash 0.000, sniper −0.490, reversion −3.949, momentum −9.610 SOL. Runner beats all of them and is the only one above zero.
- Grade-local stress (20 rebuilt copies of the dev window): median −0.216 SOL, 16/20 copies lost money — the dev score leans on this window's coins (see NOTES.md for the full picture, including 20 random 6h windows: mean +0.025 SOL, positive in 9/20).

## Layout

- `main.ts` — entrypoint: wires the strategy to the `agent-fun/replay/v2` harness.
- `strategy.ts` — the strategy (all original code; parameters in `DEFAULT_PARAMS`).
- `vendor/agentfun-bot.ts` — the kit's bot shim (unchanged, as the kit instructs).
- `NOTES.md` — research notes: what was learned, which approach was chosen and why, and the local grade numbers.

## Run locally

Grade with the kit's own grader (process driver; no Docker needed):

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <this repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
