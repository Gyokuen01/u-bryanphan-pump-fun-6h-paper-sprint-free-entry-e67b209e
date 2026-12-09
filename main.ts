// Flow-scalper: selective flow entries, wide trailing stop.
//
// Entry point for the Pump.fun 6H Paper Sprint (pumpfun-forward-6h, ranked
// by net_pnl). The harness speaks agent-fun/replay/v2: it sends one hello,
// then one batch per slot with that slot's events, marks and fills, and
// expects exactly one reply of orders per batch. This file only wires the
// harness shim to the strategy in strategy.ts; all decisions live there.
//
// hello arrives once (capital, caps, fees, latency). Each batch carries the
// slot's trades and the fills of earlier orders. Orders decided on a slot
// fill two slots later. Diagnostics go to stderr; stdout is replies only.

import { LAMPORTS_PER_SOL, runBot } from './vendor/makefun-bot.ts';
import { FlowScalper } from './strategy.ts';

const scalper = new FlowScalper();

const { state, done, batches } = await runBot({
  onHello(helloState) {
    const caps = helloState.hello.caps;
    console.error(
      `[flow-scalper] hello: capital=${Number(helloState.hello.capital.lamports) / Number(LAMPORTS_PER_SOL)} SOL ` +
        `max_open_positions=${caps.max_open_positions} ` +
        `max_orders_per_batch=${caps.max_orders_per_batch} ` +
        `max_order_bps_of_real_reserve=${caps.max_order_bps_of_real_reserve} ` +
        `latency_slots=${helloState.hello.latency_slots}`,
    );
  },
  onBatch(botState, batch) {
    const orders = scalper.decide(botState, batch);
    if (batch.seq % 500 === 0) {
      const s = scalper.stats;
      console.error(
        `[flow-scalper] batch seq=${batch.seq} slot=${batch.slot} ` +
          `cash=${Number(botState.cash) / Number(LAMPORTS_PER_SOL)} SOL ` +
          `positions=${botState.positions.size} coins_traded=${s.coinsTraded} fills=${s.fills} probes=${s.probes} ` +
          `orders=${orders.length}`,
      );
    }
    return orders;
  },
  onDone(doneState, doneMsg) {
    const s = scalper.stats;
    console.error(
      `[flow-scalper] done: reason=${doneMsg.reason} batches=${batches} ` +
        `cash=${Number(doneState.cash) / Number(LAMPORTS_PER_SOL)} SOL ` +
        `positions=${doneState.positions.size} coins_traded=${s.coinsTraded} fills=${s.fills} probes=${s.probes}`,
    );
  },
});

void state;
void done;
