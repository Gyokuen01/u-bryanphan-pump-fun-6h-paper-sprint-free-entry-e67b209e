// Launch sniper for the Pump.fun 6H Paper Sprint (pumpfun-forward-6h, ranked by net_pnl).
//
// Approach: buy a launch in its first few slots, only when the launch
// itself looks honest, then take profit fast or cut the loss and move on.
// Most new pump.fun coins bleed out within minutes, so the edge is not in
// holding winners long: it is in filtering out the rugs at the door and
// in letting the rare runner pay for the many small losers.
//
// Entry (first buy, age <= 6 slots after the CreateEvent):
//   - real SOL in the curve between 2 and 30: too small is dust, too big
//     is already somebody else's exit.
//   - the creator's own buys in the create slot between 0.2 and 1.0 SOL:
//     skin in the game, but not a bundle. Below 0.2 the creator risks
//     nothing; above 1.0 the launch is usually their own supply.
//   - at most 20 distinct non-creator buyers before entry, and the
//     creator must not have sold anything before entry.
//   - stake 0.3 SOL per coin (each buy still capped at 1% of the curve's
//     real SOL by the harness), minimum buy 0.005 SOL.
//   - up to 2 adds of 0.3 SOL, at least 2 slots after the previous buy,
//     only while the price is at or above the last buy's decision price.
//
// Exits (value = what selling the whole position would pay after curve
// fees, minus one more tx fee; basis = cost + tx fees paid so far):
//   - take profit at +40% over basis, stop loss at -20% under basis.
//   - trailing stop: once value is +20% over basis, exit on a 10% fall
//     from the best value seen.
//   - max hold 40 slots; exit at once if the creator sells while held.
//   - a coin is never re-entered after an exit.
//
// Coverage guardrail: the house needs a round trip of at least 0.01 SOL
// on each of at least 20 coins. The filters above trade ~99 coins over
// the 24h dev window (~25 per 6h), but if the count ever lags late in
// the run (fewer than 20 coins traded after 70,000 slots), tiny 0.01 SOL
// probes on relaxed-filter launches top the count up. Probes never take
// adds and are capped at 15.
//
// Tuning evidence (kit simulator sweeps on the dev window; the score that
// counts is grade-local): this setting scores +1.06 SOL over 99 coins
// with 4.2% max drawdown (halves -0.30 / +1.37; +0.66 without the single
// best coin). The unfiltered sniper scores -0.49, a 40-slot momentum
// bot -9.40, a reversion bot -3.97. The first half runs slightly
// negative in every good setting, so the edge is real but thin: it leans
// on the second half's runners, not on any single coin.
//
// Everything here is deterministic: decisions use only the events, marks
// and fills the harness delivers in each batch (and the slot numbers on
// them). No clock, no environment, no randomness.
//
// hello / batch / orders / slot: the four words the harness flow uses are
// hello (once, caps and capital), batch (one per slot, with its events and
// fills), orders (what onBatch returns) and slot (the clock of the replay).

import type { Batch, BotState, Fill, OrderInput, TradeEventRecord } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const SOL = (sol: number): bigint => BigInt(Math.round(sol * 1e9));
const BPS = 10_000n;
/** Curve fees: protocol 95 bps + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

// ---------------------------------------------------------------- tuning

/** Oldest age (slots since create) at which a first buy may be decided. */
const MAX_AGE_SLOTS = 6;
/** Lamports aimed per coin on the first buy (harness caps each reply at 1% of real SOL). */
const STAKE_SOL = 0.3;
/** Smallest single buy worth paying the tx fee for. */
const MIN_BUY_SOL = 0.005;
/** Real SOL reserve window at decision time. */
const MIN_REAL_SOL = 2;
const MAX_REAL_SOL = 30;
/** Creator's own buys in the create slot: skin in the game, not a bundle. */
const MIN_DEV_BUY_SOL = 0.2;
const MAX_DEV_BUY_SOL = 1.0;
/** Distinct non-creator buyers before entry, at most. */
const MAX_BUYERS = 20;
/** Adds after the first buy: count, size, delay, price step above last buy. */
const MAX_ADDS = 2;
const ADD_SOL = 0.3;
const ADD_DELAY_SLOTS = 2;
const ADD_STEP_BPS = 0;
/** Take profit / stop loss, as bps over/under the cost basis. */
const TAKE_PROFIT_BPS = 4000;
const STOP_LOSS_BPS = 2000;
/** Trailing stop: arm at +20% over basis, exit on a 10% fall from the best value. */
const TRAIL_ARM_BPS = 2000;
const TRAIL_BPS = 1000;
/** Exit after holding this many slots. */
const MAX_HOLD_SLOTS = 40;
/** Exit when the creator sells while held; never buy after the creator sold. */
const EXIT_ON_DEV_SELL = true;
const SKIP_DEV_SOLD = true;

/** Coverage probes: fire only late, only while under 20 coins traded. */
const PROBE_AFTER_SLOTS = 70_000;
const PROBE_COVERAGE_COINS = 20;
const PROBE_BUY_SOL = 0.01;
const PROBE_MAX = 15;
const PROBE_MIN_DEV_BUY_SOL = 0.05;
const PROBE_MAX_DEV_BUY_SOL = 2.0;
const PROBE_MIN_REAL_SOL = 0.5;
const PROBE_MAX_REAL_SOL = 60;
const PROBE_MAX_AGE_SLOTS = 300;
const PROBE_MIN_BUYERS = 3;

const MAX_SLIPPAGE_BPS = 10_000;

// ---------------------------------------------------------------- types

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

/** Everything watched about one launch, from its CreateEvent on. */
interface LaunchTape {
  mint: string;
  createSlot: number;
  creator: string;
  /** Create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  /** Creator's buys in the create slot, in lamports. */
  devBuy: bigint;
  trades: number;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last few slots, for the probe flow check. */
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Entered by a coverage probe: no adds, ever. */
  probe: boolean;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

function newTape(mint: string, createSlot: number, creator: string, vq0: bigint, vt0: bigint): LaunchTape {
  return {
    mint,
    createSlot,
    creator,
    vq0,
    vt0,
    devBuy: 0n,
    trades: 0,
    buyers: new Set(),
    bought: 0n,
    soldByOthers: 0n,
    bigSellBps: 0n,
    devSold: false,
    lastTradeSlot: createSlot,
    recent: [],
    buysSent: 0,
    spentSent: 0n,
    lastBuyVq: 0n,
    lastBuyVt: 1n,
    lastBuySlot: 0,
    probe: false,
    done: false,
    complete: false,
  };
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

// ---------------------------------------------------------------- strategy

export class LaunchSniper {
  private tapes = new Map<string, LaunchTape>();
  private held = new Map<string, Held>();
  /** Mints with a sell in flight. */
  private selling = new Set<string>();
  private coinsTraded = new Set<string>();
  private fillsSeen = 0;
  private firstSlot: number | null = null;
  private probesSent = 0;
  private buysSent = 0;
  private addsSent = 0;
  private exitsTp = 0;
  private exitsSl = 0;
  private exitsTrail = 0;
  private exitsHold = 0;
  private exitsDev = 0;

  get stats(): {
    coinsTraded: number;
    fills: number;
    probes: number;
    buys: number;
    adds: number;
    exitsTp: number;
    exitsSl: number;
    exitsTrail: number;
    exitsHold: number;
    exitsDev: number;
  } {
    return {
      coinsTraded: this.coinsTraded.size,
      fills: this.fillsSeen,
      probes: this.probesSent,
      buys: this.buysSent,
      adds: this.addsSent,
      exitsTp: this.exitsTp,
      exitsSl: this.exitsSl,
      exitsTrail: this.exitsTrail,
      exitsHold: this.exitsHold,
      exitsDev: this.exitsDev,
    };
  }

  /** Fold one batch's events and fills into the tapes, then decide the orders. */
  decide(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    this.readEvents(batch);
    this.readFills(state, batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<string, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }

    // 1. Exits first: take profit, stop loss, trailing stop, max hold, creator sell.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (this.selling.has(mint)) continue;
      const tape = this.tapes.get(mint);
      let h = this.held.get(mint);
      if (h === undefined) {
        h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: tape?.devSold ?? false };
        this.held.set(mint, h);
      }
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = pos.cost_lamports + h.txPaid;
      if (value > h.best) h.best = value;
      let exit: 'tp' | 'sl' | 'trail' | 'hold' | 'dev' | null = null;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + BigInt(TAKE_PROFIT_BPS))) exit = 'tp';
        else if (value * BPS <= basis * (BPS - BigInt(STOP_LOSS_BPS))) exit = 'sl';
        else if (
          h.best * BPS >= basis * (BPS + BigInt(TRAIL_ARM_BPS)) &&
          value * BPS <= h.best * (BPS - BigInt(TRAIL_BPS))
        ) {
          exit = 'trail';
        }
      }
      if (exit === null && state.slot - h.openedSlot >= MAX_HOLD_SLOTS) exit = 'hold';
      if (exit === null && EXIT_ON_DEV_SELL && tape !== undefined && tape.devSold && !h.devSoldAtOpen) exit = 'dev';
      if (exit === null) continue;
      if (exit === 'tp') this.exitsTp++;
      else if (exit === 'sl') this.exitsSl++;
      else if (exit === 'trail') this.exitsTrail++;
      else if (exit === 'hold') this.exitsHold++;
      else this.exitsDev++;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      this.selling.add(mint);
      if (tape !== undefined) tape.done = true;
    }

    // 2. Entries and adds.
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let open = state.committedPositionCount();
    for (const tape of this.tapes.values()) {
      if (orders.length >= cap) break;
      if (tape.done || tape.complete) continue;
      const age = state.slot - tape.createSlot;
      const isAdd = tape.buysSent > 0;
      if (!isAdd && age > MAX_AGE_SLOTS) {
        tape.done = true;
        continue;
      }
      if (age < 0) continue;
      if (isAdd) {
        if (tape.probe || tape.buysSent > MAX_ADDS) continue;
        if (!state.positions.has(tape.mint) || this.selling.has(tape.mint) || this.hasPendingBuy(state, tape.mint)) continue;
      } else if (open >= state.hello.caps.max_open_positions) {
        continue;
      }
      const curve = state.curves.get(tape.mint);
      if (curve === undefined || curve.complete) continue;
      if (tape.devSold && (SKIP_DEV_SOLD || isAdd)) {
        if (!isAdd) tape.done = true;
        continue;
      }
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      if (isAdd) {
        // A second tranche once the launch has shown it is not an instant dump.
        if (state.slot - tape.lastBuySlot < ADD_DELAY_SLOTS) continue;
        if (vq * tape.lastBuyVt * BPS < tape.lastBuyVq * vt * BigInt(10_000 + ADD_STEP_BPS)) continue;
        const maxAdd = state.maxBuyLamports(tape.mint);
        const want = SOL(ADD_SOL);
        const amount = want < maxAdd ? want : maxAdd;
        if (amount < SOL(MIN_BUY_SOL) || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: tape.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        free -= amount + tx;
        tape.buysSent += 1;
        tape.spentSent += amount;
        tape.lastBuyVq = vq;
        tape.lastBuyVt = vt;
        tape.lastBuySlot = state.slot;
        this.addsSent++;
        continue;
      }
      // Rug filter.
      const rq = curve.real_quote_reserves;
      if (rq < SOL(MIN_REAL_SOL) || rq > SOL(MAX_REAL_SOL)) continue;
      if (tape.devBuy < SOL(MIN_DEV_BUY_SOL) || tape.devBuy > SOL(MAX_DEV_BUY_SOL)) continue;
      if (tape.buyers.size > MAX_BUYERS) continue;
      const room = SOL(STAKE_SOL) - tape.spentSent;
      if (room < SOL(MIN_BUY_SOL)) continue;
      const maxBuy = state.maxBuyLamports(tape.mint);
      const amount = room < maxBuy ? room : maxBuy;
      if (amount < SOL(MIN_BUY_SOL)) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: tape.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      tape.buysSent += 1;
      tape.spentSent += amount;
      tape.lastBuyVq = vq;
      tape.lastBuyVt = vt;
      tape.lastBuySlot = state.slot;
      this.buysSent++;
      open += 1;
    }

    // 3. Coverage probe: keep the 20-coin guardrail in reach when the rug
    // filter leaves too few coins, late in the run only.
    if (
      this.firstSlot !== null &&
      this.coinsTraded.size < PROBE_COVERAGE_COINS &&
      state.slot - this.firstSlot > PROBE_AFTER_SLOTS &&
      this.probesSent < PROBE_MAX &&
      orders.length < cap &&
      open < state.hello.caps.max_open_positions
    ) {
      for (const tape of this.tapes.values()) {
        if (orders.length >= cap) break;
        if (tape.done || tape.complete || tape.buysSent > 0) continue;
        const age = state.slot - tape.createSlot;
        if (age < 0 || age > PROBE_MAX_AGE_SLOTS) continue;
        if (tape.devSold) continue;
        if (tape.devBuy < SOL(PROBE_MIN_DEV_BUY_SOL) || tape.devBuy > SOL(PROBE_MAX_DEV_BUY_SOL)) continue;
        const curve = state.curves.get(tape.mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        if (rq < SOL(PROBE_MIN_REAL_SOL) || rq > SOL(PROBE_MAX_REAL_SOL)) continue;
        const fl = this.recentFlow(tape, state.slot);
        if (fl.buyers < PROBE_MIN_BUYERS || fl.net < 0n) continue;
        const maxBuy = state.maxBuyLamports(tape.mint);
        const amount = SOL(PROBE_BUY_SOL) < maxBuy ? SOL(PROBE_BUY_SOL) : maxBuy;
        if (amount < SOL(MIN_BUY_SOL) || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: tape.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        free -= amount + tx;
        tape.buysSent += 1;
        tape.spentSent += amount;
        tape.lastBuyVq = curve.virtual_quote_reserves;
        tape.lastBuyVt = curve.virtual_token_reserves;
        tape.lastBuySlot = state.slot;
        tape.probe = true;
        this.probesSent++;
        this.buysSent++;
        break;
      }
    }

    return orders;
  }

  // ------------------------------------------------------------ internals

  private hasPendingBuy(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  private hasPendingSell(state: BotState, mint: string): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  private readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        this.tapes.set(
          e.mint,
          newTape(e.mint, e.slot, e.creator, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        );
      } else if (e.event === 'TradeEvent') {
        const tape = this.tapes.get(e.mint);
        if (tape === undefined) continue;
        const t = e as TradeEventRecord;
        const sol = BigInt(t.sol_amount);
        tape.trades += 1;
        tape.lastTradeSlot = e.slot;
        tape.recent.push({ slot: e.slot, isBuy: t.is_buy, sol, user: t.user });
        const isDev = t.user === tape.creator;
        if (t.is_buy) {
          tape.bought += sol;
          if (isDev && e.slot === tape.createSlot) tape.devBuy += sol;
          else if (!isDev) tape.buyers.add(t.user);
        } else if (isDev) {
          tape.devSold = true;
        } else {
          tape.soldByOthers += sol;
          const rqBefore = BigInt(t.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > tape.bigSellBps) tape.bigSellBps = bps;
          }
        }
      } else {
        const tape = this.tapes.get(e.mint);
        if (tape !== undefined) {
          tape.complete = true;
          tape.done = true;
        }
      }
    }
    // Prune recent ticks older than 400 slots so the tapes stay small.
    for (const tape of this.tapes.values()) {
      while (tape.recent.length > 0 && batch.slot - tape.recent[0].slot > 400) tape.recent.shift();
    }
  }

  private readFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // A harness close (complete / flatten / write-off).
        this.held.delete(f.mint);
        this.selling.delete(f.mint);
        continue;
      }
      if (f.status === 'filled') this.fillsSeen++;
      const h = this.held.get(f.mint);
      if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
        this.coinsTraded.add(f.mint);
        this.held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          best: 0n,
          devSoldAtOpen: this.tapes.get(f.mint)?.devSold ?? false,
        });
      }
    }
    for (const mint of [...this.selling]) {
      if (!this.hasPendingSell(state, mint)) this.selling.delete(mint);
    }
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint) && !this.selling.has(mint) && !this.hasPendingBuy(state, mint)) {
        this.held.delete(mint);
      }
    }
  }

  /** Net flow and distinct buyers over the last 40 slots, for probes. */
  private recentFlow(tape: LaunchTape, slot: number): { net: bigint; buyers: number } {
    const from = slot - 40;
    let net = 0n;
    const buyers = new Set<string>();
    for (const t of tape.recent) {
      if (t.slot <= from) continue;
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== tape.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    return { net, buyers: buyers.size };
  }
}
