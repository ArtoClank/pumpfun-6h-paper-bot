// Runner: early-entry momentum on pump.fun bonding curves, with pyramiding and a
// trailing stop.
//
// What the research says (see NOTES.md in the repo root for the numbers):
// - A pump.fun curve is a constant-product AMM (price = virtual SOL / virtual tokens).
//   Price only rises while net SOL flows in; ~65% of coins peak at least +10% above
//   their create price, ~25% reach +100%, ~4% reach +1000% — but almost all of them
//   bleed back to near zero afterwards. The money is in catching the run-up early
//   and leaving on the first real reversal, not in picking the "best" coin.
// - You cannot buy size at launch: every reply's buys on one mint are capped at 1%
//   of the curve's real SOL reserve, and real SOL starts at 0. So the bot buys a
//   small starter as soon as a coin shows real money and upward flow, then pyramids
//   into it batch by batch while the price keeps stepping up and the reserve grows.
//   A coin that never attracts money never gets size; a runner accumulates size
//   exactly while it is running.
// - Fees are 1.25% of size per side plus 105k lamports per order, so every round
//   trip costs roughly 2.5% of stake plus two tx fees. Entries must therefore be
//   selective (real inflow, several distinct buyers, creator not selling) and exits
//   fast (trailing stop, hard stop, fade, creator sell, time limit).
// - The house pilots lose on the dev window (momentum -9.6 SOL by pyramiding 2 SOL
//   into late entries, reversion -3.9 SOL by catching falling knives, sniper -0.49
//   SOL by buying every launch at age 0-3 with a 10-slot hold). This bot differs:
//   it enters only on confirmed inflow, sizes by the reserve cap, never holds past
//   a short window, and caps total exposure so a bad stretch cannot sink it.
//
// Pure function of the batches the harness sends: no clock, no randomness, no I/O,
// so the two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since CreateEvent) at which a coin may be bought. */
  minAge: number;
  /** Real SOL a curve must hold before an entry is allowed. */
  minRqSol: number;
  /** Price must be at least this far above the create price to enter. */
  minRunup: number;
  /** Net SOL (buys minus sells) over flowWindow slots required to enter. */
  minFlowSol: number;
  /** Distinct non-creator buyers required before entry. */
  minBuyers: number;
  /** Lookback (slots) for the entry flow check. */
  flowWindow: number;
  /** First buy of a position (SOL); the 1%-of-reserve cap usually binds first. */
  initialSol: number;
  /** Each add-on buy (SOL); the cap usually binds first. */
  addSol: number;
  /** Most SOL in one position in total. */
  maxStakeSol: number;
  /** Smallest buy worth sending (tx fees are 105k lamports per order). */
  minBuySol: number;
  /** Add only once the price is this far above the last buy's decision price. */
  addStep: number;
  /** Add only while net SOL over flowWindow is at least this. */
  addMinFlowSol: number;
  /** Never buy/add once real SOL passes this (near completion the curve is a cliff). */
  maxRqSol: number;
  /** Sell when liquidation value reaches cost * (1 + takeProfit). 0 = off. */
  takeProfit: number;
  /** Most SOL the creator may have bought in the create slot (a big dev buy is a dump in waiting). */
  maxDevBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: once peak value reached cost * (1 + trailArm), sell on a fall of trail from peak. */
  trail: number;
  trailArm: number;
  /** Sell when net SOL over fadeWindow slots falls below -fadeSol. */
  fadeWindow: number;
  fadeSol: number;
  /** Sell at once on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Sell after holding this many slots regardless. */
  maxHold: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing: the run must end with at least 20 coins at >= 0.01 SOL round
   *  trips. When the bot's own fills or coins lag the pace, it opens tiny probe round
   *  trips (buy probeSol, sell it as soon as it lands) until back on pace. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  minRqSol: 20,
  minRunup: 0.3,
  minFlowSol: 0.1,
  minBuyers: 10,
  flowWindow: 20,
  initialSol: 0.05,
  addSol: 0.05,
  maxStakeSol: 0.3,
  minBuySol: 0.005,
  addStep: 0.02,
  addMinFlowSol: 0,
  maxRqSol: 60,
  maxDevBuySol: 1,
  takeProfit: 0.2,
  buySlipBps: 1500,
  stopLoss: 0.15,
  trail: 0.25,
  trailArm: 0.05,
  fadeWindow: 30,
  fadeSol: 1000,
  bigSellSol: 1000,
  maxHold: 100,
  cooldown: 150,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 2,
  targetCoins: 30,
  targetFills: 60,
  paceSecs: 7200,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string | null;
  createPrice: number;
  trades: Trade[];
  buyers: Set<string>;
  entries: number;
  lastExit: number;
  devSold: boolean;
  devBuy: number;
  complete: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.flowWindow, p.fadeWindow) + 5;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, createPrice: 0, trades: [], buyers: new Set(), entries: 0, lastExit: -1e12, devSold: false, devBuy: 0, complete: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const tr = c.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal: real money in, price stepping up from create, several buyers, creator holding. */
  const entrySignal = (c: Coin, now: number, rqSol: number, price: number): boolean => {
    if (c.created === null || c.createPrice <= 0) return false;
    if (now - c.created < p.minAge) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (price < c.createPrice * (1 + p.minRunup)) return false;
    if (c.devSold) return false;
    if (c.devBuy > p.maxDevBuySol) return false;
    if (c.buyers.size < p.minBuyers) return false;
    if (flow(c, now, p.flowWindow) < p.minFlowSol) return false;
    return true;
  };

  /** Debug rows: one per buy/sell decision, for offline analysis (not used by the bot). */
  const debugRows: string[] = [];
  const dbg = (kind: string, mint: Pubkey, now: number, extra: string): void => {
    debugRows.push([kind, mint, now, extra].join('\t'));
  };

  return {
    getDebug(): string[] {
      return debugRows;
    },
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          if (e.is_buy && e.user !== c.creator) c.buyers.add(e.user);
          if (e.is_buy && e.user === c.creator && e.slot === c.created) c.devBuy += sol;
          if (!e.is_buy && e.user === c.creator) c.devSold = true;
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
          traded.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          coinOf(e.mint).complete = true;
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Liquidation value of a position (SOL, curve and tx fees deducted).
      const valueOf = (mint: Pubkey, tokens: bigint): number => {
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : curve ? Number(curve.virtual_quote_reserves) : 0;
        const vt = mk ? Number(mk.virtual_token_reserves) : curve ? Number(curve.virtual_token_reserves) : 0;
        if (vt <= 0) return 0;
        const t = Number(tokens);
        return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // 1. Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = valueOf(mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const c = coinOf(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit) && p.takeProfit > 0) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(c, now, p.fadeWindow) < -p.fadeSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && c.devSold) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        dbg('sell', mint, now, `value=${value.toFixed(4)} cost=${cost.toFixed(4)} peak=${h.peakValue.toFixed(4)} held=${now - h.opened}`);
      }

      // 2. Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 3. Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
          if (!entrySignal(c, now, rqSol, price)) continue;
          want = p.initialSol;
        } else {
          // Pyramid into strength only: price stepped up from the last add and inflow continues.
          if (h.exiting || !h.filled || h.invested >= p.maxStakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(c, now, p.flowWindow) < p.addMinFlowSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.maxStakeSol - h.invested);
        }
        // The 1%-of-real-reserve cap, with a margin for the harness's own-flow shift.
        const capSol = Math.floor(Number(state.maxBuyLamports(mint)) * 0.95) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        if (h === undefined) {
          dbg('buy', mint, now, `amount=${amount.toFixed(4)} rq=${rqSol.toFixed(2)} price=${price.toExponential(3)} create=${c.createPrice.toExponential(3)} runup=${(price / c.createPrice - 1).toFixed(3)} buyers=${c.buyers.size} flow=${flow(c, now, p.flowWindow).toFixed(3)} age=${now - (c.created ?? now)}`);
        }
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
          c.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // 4. Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
