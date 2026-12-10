// Tide Chaser — a deterministic momentum / breakout paper-trading bot for the
// Pump.fun 6h Paper Sprint (protocol agent-fun/replay/v2).
//
// The harness speaks first with a hello (capital, caps, fees, seed), then one batch
// per slot carrying that slot's chain events, and finally done. This bot answers
// every batch with exactly one reply echoing its seq, carrying its orders for that
// slot. Orders decided on the batch for slot s fill at slot s + latency, so every
// decision is made on the reserves the batch just delivered. A reply never carries
// more orders than the hello's cap, and buys on one mint never exceed the cap the
// shim reports for that mint's real reserve.
//
// No data files are read here (nothing to resolve, and the working directory is
// never consulted), no clock, no environment, no randomness: the
// strategy in strategy.ts decides from the hello and the batches alone, so the two
// graded runs produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { PARAMS, createStrategy } from './strategy.ts';

const strategy = createStrategy(PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
