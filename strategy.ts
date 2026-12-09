// Flow-scalper for the Pump.fun 6H Paper Sprint (pumpfun-forward-6h, ranked by net_pnl).
//
// Idea: buy only when fresh money is actually flowing into a young curve.
// A breakout entry needs a 40-slot window with many distinct buyers, a clear
// net SOL inflow, a price that rose and is holding near its window high, no
// single buyer dominating the flow, and a creator who has never sold. A
// second path buys the recovery after a deep dump reclaims from its low.
// Exits are a hard stop, a trailing stop armed only once the trade is in
// profit, and a max hold; there is no fixed take-profit, so runners can run.
//
// Everything here is deterministic: decisions use only the events and marks
// the harness delivers in each batch (and the slot numbers on them). No
// clock, no environment, no randomness.
//
// hello / batch / orders / slot: the four words the harness flow uses are
// hello (once, caps and capital), batch (one per slot, with its events and
// fills), orders (what onBatch returns) and slot (the clock of the replay).

import type { Batch, BotState, Fill, OrderInput, TradeEventRecord } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const SOL = (sol: number): bigint => BigInt(Math.round(sol * 1e9));

// ---------------------------------------------------------------- tuning

const BREAKOUT_WINDOW_SLOTS = 40;
const BREAKOUT_MIN_BUYERS = 14;
const BREAKOUT_MIN_INFLOW_SOL = 0.5;
const BREAKOUT_MIN_RISE_PCT = 0.04;
const BREAKOUT_NEAR_HIGH_PCT = 0.03;
const BREAKOUT_MAX_TOP_BUYER_SHARE = 0.5;
const AGE_MIN_SLOTS = 30;
const AGE_MAX_SLOTS = 900;
const REAL_SOL_MIN = 5;
const REAL_SOL_MAX = 40;

const RECOVERY_DUMP_PCT = 0.3;
const RECOVERY_RECLAIM_PCT = 0.2;
const RECOVERY_MIN_BUYERS = 8;
const RECOVERY_MIN_INFLOW_SOL = 0.2;
const RECOVERY_AGE_MAX_SLOTS = 1500;
const RECOVERY_REAL_SOL_MIN = 3;
const RECOVERY_REAL_SOL_MAX = 60;

const FIRST_BUY_SOL = 0.2;
const PYRAMID_ADD_SOL = 0.4;
const MAX_SPENT_PER_COIN_SOL = 1.0;
const PYRAMID_MIN_GAIN_PCT = 0.05;
const PYRAMID_MIN_GAP_SLOTS = 20;
const PYRAMID_MIN_INFLOW_SOL = 0.3;
const PYRAMID_MIN_BUYERS = 10;

const HARD_STOP_PCT = 0.1;
const TRAILING_STOP_PCT = 0.35;
const TRAILING_ARM_PCT = 0.1;
const MAX_HOLD_SLOTS = 1200;
const MAX_ENTRIES_PER_COIN = 2;
const COOLDOWN_SLOTS = 300;

// Coverage guardrail: the house needs a round trip of at least 0.01 SOL on
// each of at least 20 coins. When breakout entries alone are not reaching
// that pace, tiny probes on the freshest positive-flow coins fill the gap.
const COVERAGE_TARGET_COINS = 25;
const PROBE_BUY_SOL = 0.01;
const PROBE_MIN_BUYERS = 6;
const PROBE_MIN_INFLOW_SOL = 0.05;
const PROBE_MIN_RISE_PCT = 0.02;
const MAX_PROBES = 25;

const MAX_SLIPPAGE_BPS = 500;
const MIN_BUY_LAMPORTS = SOL(0.05);
const MAX_ORDERS_PER_BATCH = 10;

// ---------------------------------------------------------------- per-coin book

interface TradeTick {
  slot: number;
  price: number; // SOL per token, from virtual reserves (post-trade)
  isBuy: boolean;
  user: string;
  sol: number; // SOL moved in the trade
}

interface CoinBook {
  mint: string;
  creator: string | null;
  createdSlot: number | null;
  trades: TradeTick[];
  high: number; // highest price seen since creation
  lowAfterHigh: number; // lowest price since the high was set
  dipped: boolean; // price fell >= RECOVERY_DUMP_PCT below its high
  creatorSold: boolean;
  entries: number; // buy fills, lifetime
  entrySlot: number; // slot of the first buy fill
  lastBuySlot: number;
  spentLamports: bigint; // buy fills still held (reset when fully closed)
  peak: number; // highest price while holding
  cooldownUntil: number;
  roundTrips: number;
}

function newBook(mint: string): CoinBook {
  return {
    mint,
    creator: null,
    createdSlot: null,
    trades: [],
    high: 0,
    lowAfterHigh: Number.POSITIVE_INFINITY,
    dipped: false,
    creatorSold: false,
    entries: 0,
    entrySlot: -1,
    lastBuySlot: -1,
    spentLamports: 0n,
    peak: 0,
    cooldownUntil: -1,
    roundTrips: 0,
  };
}

// ---------------------------------------------------------------- strategy

export class FlowScalper {
  private books = new Map<string, CoinBook>();
  private coinsTraded = new Set<string>();
  private probesSent = 0;
  private fillsSeen = 0;

  get stats(): { coinsTraded: number; fills: number; probes: number } {
    return { coinsTraded: this.coinsTraded.size, fills: this.fillsSeen, probes: this.probesSent };
  }

  /** Fold one batch's events and fills into the books, then decide the orders. */
  decide(state: BotState, batch: Batch): OrderInput[] {
    this.applyEvents(batch);
    this.applyFills(state, batch);
    const orders: OrderInput[] = [];
    const cap = Math.min(state.hello.caps.max_orders_per_batch, MAX_ORDERS_PER_BATCH);
    const slot = batch.slot;

    // 1. Manage what we hold: stops, trailing stops, max hold.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= cap) break;
      const book = this.books.get(mint);
      const curve = state.curves.get(mint);
      if (!book || !curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > book.peak) book.peak = price;
      const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount); // lamports per token
      const priceLamports = price * 1e9;
      let exit = false;
      if (priceLamports <= avgCost * (1 - HARD_STOP_PCT)) exit = true; // hard stop -10%
      if (!exit && book.peak * 1e9 >= avgCost * (1 + TRAILING_ARM_PCT) && price <= book.peak * (1 - TRAILING_STOP_PCT)) {
        exit = true; // trailing stop 35% from peak, armed at +10%
      }
      if (!exit && book.entrySlot >= 0 && slot - book.entrySlot >= MAX_HOLD_SLOTS) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        continue;
      }
      // 2. Pyramid: price rising and flow still coming in, up to 1.0 SOL total.
      const spentSol = Number(book.spentLamports) / 1e9;
      if (
        spentSol < MAX_SPENT_PER_COIN_SOL - 0.09 &&
        priceLamports > avgCost * (1 + PYRAMID_MIN_GAIN_PCT) &&
        slot - book.lastBuySlot >= PYRAMID_MIN_GAP_SLOTS
      ) {
        const win = this.windowStats(book, slot);
        if (win && win.buyers >= PYRAMID_MIN_BUYERS && win.netInflowSol >= PYRAMID_MIN_INFLOW_SOL) {
          const add = Math.min(PYRAMID_ADD_SOL, MAX_SPENT_PER_COIN_SOL - spentSol);
          this.tryBuy(state, mint, SOL(add), orders);
        }
      }
    }

    // 3. Fresh entries: breakout first, recovery second.
    const maxOpen = state.hello.caps.max_open_positions;
    for (const [mint, book] of this.books) {
      if (orders.length >= cap) break;
      if (state.positions.has(mint)) continue;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= maxOpen) break;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (book.entries >= MAX_ENTRIES_PER_COIN) continue;
      if (slot < book.cooldownUntil) continue;
      if (book.creatorSold) continue;
      if (book.createdSlot === null) continue;
      const age = slot - book.createdSlot;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      const win = this.windowStats(book, slot);
      if (!win) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;

      const breakout =
        age >= AGE_MIN_SLOTS &&
        age <= AGE_MAX_SLOTS &&
        realSol >= REAL_SOL_MIN &&
        realSol <= REAL_SOL_MAX &&
        win.buyers >= BREAKOUT_MIN_BUYERS &&
        win.netInflowSol >= BREAKOUT_MIN_INFLOW_SOL &&
        win.risePct >= BREAKOUT_MIN_RISE_PCT &&
        price >= win.high * (1 - BREAKOUT_NEAR_HIGH_PCT) &&
        win.topBuyerShare <= BREAKOUT_MAX_TOP_BUYER_SHARE;

      const recovery =
        !breakout &&
        book.dipped &&
        age >= AGE_MIN_SLOTS &&
        age <= RECOVERY_AGE_MAX_SLOTS &&
        realSol >= RECOVERY_REAL_SOL_MIN &&
        realSol <= RECOVERY_REAL_SOL_MAX &&
        book.lowAfterHigh !== Number.POSITIVE_INFINITY &&
        price >= book.lowAfterHigh * (1 + RECOVERY_RECLAIM_PCT) &&
        win.buyers >= RECOVERY_MIN_BUYERS &&
        win.netInflowSol >= RECOVERY_MIN_INFLOW_SOL;

      if (breakout || recovery) {
        this.tryBuy(state, mint, SOL(FIRST_BUY_SOL), orders);
      }
    }

    // 4. Coverage probe: keep the 20-coin guardrail in reach even when
    // breakouts are scarce. One tiny probe per batch at most.
    if (
      this.coinsTraded.size < COVERAGE_TARGET_COINS &&
      this.probesSent < MAX_PROBES &&
      orders.length < cap &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < maxOpen
    ) {
      for (const [mint, book] of this.books) {
        if (orders.length >= cap) break;
        if (state.positions.has(mint) || this.coinsTraded.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || book.creatorSold) continue;
        if (book.createdSlot === null) continue;
        const age = slot - book.createdSlot;
        if (age < AGE_MIN_SLOTS || age > AGE_MAX_SLOTS) continue;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (realSol < 3 || realSol > 60) continue;
        const win = this.windowStats(book, slot);
        if (!win || win.buyers < PROBE_MIN_BUYERS || win.netInflowSol < PROBE_MIN_INFLOW_SOL || win.risePct < PROBE_MIN_RISE_PCT) continue;
        if (this.tryBuy(state, mint, SOL(PROBE_BUY_SOL), orders)) {
          this.probesSent++;
          break;
        }
      }
    }

    return orders;
  }

  // ------------------------------------------------------------ internals

  private tryBuy(state: BotState, mint: string, amount: bigint, orders: OrderInput[]): boolean {
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_BUY_LAMPORTS) return false;
    const size = amount > cap ? cap : amount;
    const already = orders.filter((o) => o.side === 'buy' && o.mint === mint).reduce((s, o) => s + BigInt(o.quote_lamports), 0n);
    if (already + size > cap) return false;
    const free = state.freeCashLamports() - orders.reduce((s, o) => s + (o.side === 'buy' ? BigInt(o.quote_lamports) : 0n) + state.txFeeLamports(), 0n);
    if (free < size + state.txFeeLamports()) return false;
    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
    return true;
  }

  private applyEvents(batch: Batch): void {
    for (const e of batch.events) {
      const book = this.books.get(e.mint) ?? newBook(e.mint);
      if (!this.books.has(e.mint)) this.books.set(e.mint, book);
      if (e.event === 'CreateEvent') {
        book.creator = e.creator;
        book.createdSlot = e.slot;
        const price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (price > 0 && book.high === 0) book.high = price;
      } else if (e.event === 'TradeEvent') {
        const t = e as TradeEventRecord;
        const price = priceOf(t.virtual_quote_reserves, t.virtual_token_reserves);
        const sol = Number(t.sol_amount) / 1e9;
        if (price > 0) {
          book.trades.push({ slot: e.slot, price, isBuy: t.is_buy, user: t.user, sol });
          if (price > book.high) {
            book.high = price;
            book.lowAfterHigh = Number.POSITIVE_INFINITY;
            book.dipped = false;
          } else if (book.high > 0 && price <= book.high * (1 - RECOVERY_DUMP_PCT)) {
            book.dipped = true;
          }
          if (book.dipped && price < book.lowAfterHigh) book.lowAfterHigh = price;
        }
        if (book.creator !== null && t.user === book.creator && !t.is_buy) book.creatorSold = true;
        // Prune trades older than 1500 slots so the book stays small.
        while (book.trades.length > 0 && batch.slot - book.trades[0].slot > 1500) book.trades.shift();
      }
    }
    // Drop books for curves that completed and hold nothing, to bound memory.
    if (this.books.size > 4000) {
      for (const [mint, book] of this.books) {
        if (book.trades.length === 0 && book.entries === 0) this.books.delete(mint);
      }
    }
  }

  private applyFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      this.fillsSeen++;
      const book = this.books.get(f.mint);
      if (!book) continue;
      if (f.side === 'buy') {
        this.coinsTraded.add(f.mint);
        book.entries++;
        if (book.entrySlot < 0) book.entrySlot = f.slot;
        book.lastBuySlot = f.slot;
        book.spentLamports += BigInt(f.quote_lamports);
      } else {
        // A sell that empties the position closes the round trip.
        if (!state.positions.has(f.mint)) {
          book.roundTrips++;
          book.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
          book.spentLamports = 0n;
          book.peak = 0;
          book.entrySlot = -1;
        }
      }
    }
  }

  /** Flow stats over the last BREAKOUT_WINDOW_SLOTS slots, or null when too thin. */
  private windowStats(book: CoinBook, slot: number): {
    buyers: number;
    netInflowSol: number;
    risePct: number;
    high: number;
    topBuyerShare: number;
  } | null {
    const from = slot - BREAKOUT_WINDOW_SLOTS;
    let firstPrice = 0;
    let lastPrice = 0;
    let high = 0;
    let buys = 0;
    let sells = 0;
    const perBuyer = new Map<string, number>();
    const buyers = new Set<string>();
    let n = 0;
    for (const t of book.trades) {
      if (t.slot <= from) continue;
      n++;
      if (firstPrice === 0) firstPrice = t.price;
      lastPrice = t.price;
      if (t.price > high) high = t.price;
      if (t.isBuy) {
        buys += t.sol;
        buyers.add(t.user);
        perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      } else {
        sells += t.sol;
      }
    }
    if (n < 5 || firstPrice <= 0 || lastPrice <= 0) return null;
    let top = 0;
    for (const v of perBuyer.values()) if (v > top) top = v;
    return {
      buyers: buyers.size,
      netInflowSol: buys - sells,
      risePct: lastPrice / firstPrice - 1,
      high,
      topBuyerShare: buys > 0 ? top / buys : 1,
    };
  }
}

/** Price in SOL per token from virtual reserves; 0 when unusable. */
function priceOf(virtualQuote: string | bigint, virtualToken: string | bigint): number {
  const q = Number(virtualQuote);
  const t = Number(virtualToken);
  if (!(q > 0) || !(t > 0)) return 0;
  return q / t;
}
