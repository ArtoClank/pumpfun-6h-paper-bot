# Research notes — Runner (pump.fun 6H paper bot)

## What I learned before building

Sources: the kit itself (RULES.txt, competition.yaml, pilot baselines + tools,
SDK), the dev dataset (128,058 events, 1,222 mints over ~44.7h), and web
research on pump.fun bonding curves and memecoin trading styles
(Coin98, Bybit, CoinPaprika, Solana Compass, MoonHydra, Thrive, SolanaTools).

### Bonding-curve mechanics
- pump.fun uses a constant-product curve: `virtual_token_reserves ×
  virtual_sol_reserves = k`. Price = virtual SOL / virtual tokens. A new coin
  starts at 1,073,000,000 virtual tokens / 30 virtual SOL, 0 real SOL.
- Price rises only while net SOL flows in; sells push it back down the same
  curve. The curve completes ("graduates") at ~85 SOL real; the climb steepens
  near the end.
- Fees in this replay: 95 bps protocol + 30 bps creator = 1.25% per side,
  plus 5,000 + 100,000 lamports tx fee per order, plus a 2% failed-tx draw.
  A round trip costs ~2.5% of stake + 210k lamports.

### Dev-dataset facts (measured, not assumed)
- 1,222 mints, 1,123 with trades, 35 completed; ~25 new coins/hour.
- Peak price vs create price: ≥1.1x for 64.6% of coins, ≥1.5x for 42.7%,
  ≥2x for 25.5%, ≥3x for 12.9%, ≥5x for 7.1%, ≥10x for 4.1%.
- Median price right after the first trade is already +6.7% (the creator's
  own buy pumps it); 12.8% of creators sell within the first 10 slots.
- Only 12% of coins hold ≥10 SOL real at age 150 slots — real money is rare.
- Naive expectancy (ignoring the size cap and latency): buying at the first
  trade with +20% TP / −10% SL / 500-slot hold is +3.9 SOL over all 1,123
  coins at 0.05 SOL stake; buying once real SOL ≥ 3 and price ≥ 1.2x is
  +3.5 SOL over 634 coins. Momentum-style entries (+10% over 5 trades) are
  ~breakeven. So the edge is in *early* entry with *time to run*, not in
  chasing moves that already happened.

### Why the house pilots lose (graded locally, process driver)
- hold-cash: 0.000 SOL (the bar: a prize needs net PnL > 0).
- equal-weight: −0.019 SOL, only 5 coins (buys 5, never sells).
- momentum: −9.610 SOL, 86 trips, 5.8% win rate, 96% drawdown — pyramids up
  to 2 SOL into entries 500+ slots old, i.e. after the move.
- reversion: −3.949 SOL, 425 trips, 26.6% win rate — dips keep dipping; most
  coins trend to zero.
- sniper: −0.490 SOL, 353 coins, 12.5% win rate, 5.3% drawdown — closest to
  breakeven: buys every launch at age 0–3 with a 10-slot hold, too impatient
  and unfiltered.

### The binding constraint
Every reply's buys on one mint are capped at 1% of that mint's real SOL
reserve, and real SOL starts at 0. You cannot put 0.05 SOL into a fresh coin;
you can only put in ~0.005 SOL after a 0.5 SOL dev buy. Size has to be *earned*
as the reserve grows — which is exactly what pyramiding does. A strategy that
assumes it can buy a fixed stake at entry is unimplementable; the pilots'
sizing only works because the cap, not their stake, binds.

## Approach chosen and why
Early-entry momentum with reserve-cap pyramiding and a trailing stop:
1. Enter small as soon as a coin shows real money + upward flow + several
   distinct buyers + no creator sell (the naive analysis says early entries
   with time to run have positive expectancy; late momentum entries do not).
2. Add size batch by batch only while the price steps up and inflow continues
   (size follows the reserve cap, so runners get size and duds stay tiny).
3. Exit on trailing stop / hard stop / fade / creator sell / big sell / time
   limit — never hold a bleeding coin hoping it comes back.
4. Cap exposure (0.30 SOL/coin, 2 SOL total, 5 positions) so a bad stretch
   cannot breach the 50% drawdown guardrail.
5. Probe round trips only as a guardrail safety net (20 coins × 0.01 SOL).

Parameters were swept on the dev window and on 6h slices of it (the final
window is 6h), scoring the mean across slices and fail keys, preferring flat
regions over a single best cell. Sweep history (full-window net PnL):
- v1 loose momentum (rq≥0.5, buyers≥3, trail 0.15, SL 0.20, hold 1500): −5.98
- v2 tighter exits (SL 0.10, trail 0.08, hold 300, stake 0.15): −2.79
- v3 + take-profit 0.15: −1.07
- v4 strict entry (rq≥20, buyers≥10, runup≥0.3, stake 0.30): −0.33
- v5 + dev-buy filter (≤1 SOL) + cheaper probes + looser exits: −0.04
- v6 trail 0.25 / TP 0.20 / SL 0.15 / hold 100: **+0.14** (first positive)
- v7/v8 refinements (trail 0.25–0.35, TP 0.2, sizing, slippage): flat around
  +0.12…+0.14 — the chosen cell is a plateau, not a spike.
Final params (strategy.ts DEFAULT_PARAMS): minRqSol 20, minBuyers 10,
minRunup 0.3, minFlowSol 0.1, maxDevBuySol 1, initialSol 0.05, addSol 0.05,
maxStakeSol 0.3, takeProfit 0.2, stopLoss 0.15, trail 0.25, trailArm 0.05,
maxHold 100, cooldown 150, maxEntries 2, maxExposureSol 2, targetCoins 30,
targetFills 60, paceSecs 7200, probeSol 0.01. Fade and big-sell exits are
off (never triggered in sweeps; the TP/SL/trail/hold exits do the work).

## Local grade numbers (kit grader, process driver, 2026-12-08)
- Dev window (full 44.7h): **+0.115 SOL** net PnL, return +1.15%, Sharpe 0.08,
  max drawdown 0.023, 407 fills, 89 coins, 126 round trips, 34.9% win rate,
  fees 0.321 SOL, tx fees 0.043 SOL, 4 failed txs, 4 rejected orders.
  90% bootstrap interval [−0.39, +0.66] SOL. Net without the top 3 coins
  −0.270 SOL (gains concentrate in a few runners, as in every pump.fun bot).
- Same bot in the local sim port: +0.144 SOL (the grader's own fail draw
  differs slightly); mean over 3 fail keys +0.093, worst +0.034; without
  failed txs +0.111; at 2x fees −0.324 (fees are the whole game).
- 6h slices (8 slices, coins created in-slice only): mean +0.001 SOL/slice,
  range −0.085…+0.202; coins per slice 22–34 (guardrail needs ≥20 — met with
  margin thanks to front-loaded probes); max drawdown per slice ≤0.016.
- grade-local --stress (20 rebuilt copies of the dev window): median −0.216
  SOL, p10 −0.583, p90 +0.019, 16/20 copies lost money, dev score above 90%
  of copies. Both stress warnings fire — the dev score leans on this window's
  particular coins. Caveat: the stress copies are block-reshuffled, which
  scrambles within-coin price paths, so they are harsher than a fresh real
  window (see random windows below).
- Random 6h windows (20 random starts, coins created in-window — the closest
  proxy for the fresh final window): mean **+0.025 SOL/window**, median
  −0.002, p10 −0.088, p90 +0.181, positive in 9/20 windows; 33.9 coins and
  41.8 trips per window, 25% win rate. Tighter (rq25/buy12/dev0.75) and
  looser (rq15/buy8/dev1.5) variants both average negative (−0.045, −0.037);
  probes-only averages −0.017 (the guardrail costs ~0.017/window); a
  sniper-like config averages −0.190. The chosen config is the best of the
  tested ones on fresh draws — but a single 6h final window is still close
  to a coin flip (mean +0.025, median ≈ 0).
- House baselines for comparison: hold-cash 0.000, sniper −0.490, reversion
  −3.949, momentum −9.610 SOL. Runner is the only bot above zero.
- Honest caveat: the edge is thin and the final 6h window is unseen — a
  single 6h draw is noisy (slices range −0.085…+0.202). The bot is built to
  be robust (flat parameter plateau, drawdown 2%, guardrail met with margin)
  rather than tuned to one lucky window.
