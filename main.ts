// Runner: early-entry momentum bot for the pump.fun 6H paper replay.
// The strategy lives in strategy.ts; this file only wires it to the harness
// (agent-fun/replay/v2) through the vendor shim. The bot answers every batch
// with its orders for that slot — hello, batch, orders, slot are the protocol's
// own words, and the run is fully deterministic: no clock, no randomness, no
// I/O, so the two graded executions produce byte-identical action logs.
// Tuned params live in strategy.ts DEFAULT_PARAMS (swept on the dev window
// and on 6h slices of it; see NOTES.md for the numbers).

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
