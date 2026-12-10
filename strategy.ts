// Tide Chaser — momentum / breakout strategy for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, in my own words: new bonding curves either catch a wave of real buyers or they die.
// This bot only steps in when a curve that already has real size (tens of SOL of real
// reserve) shows buyers arriving faster and faster — net SOL flowing in over a short
// rolling window, spread over several distinct wallets, with the price sitting near the
// window's high and the newer half of the window pulling in more than the older half.
// It buys once, small, and never pyramids: adding into strength bought the top of moves
// that then reversed. It banks half the position as soon as it is up a little, then lets
// the rest ride under a trailing stop that only arms once the position has been clearly
// in profit, with a wide stop-loss and a long hold limit so runners get room. A drawdown
// guard stops new buys after a moderate equity dip and flattens everything after a
// deeper one. A pace probe loosens the entry filters — including the reserve bar — late
// in the run if too few coins have round-tripped, so the 20-coin guardrail stays in
// reach on a short final window where few coins ever reach full size.
//
// Everything here is deterministic: decisions come only from the hello and the batches the
// harness sends (slot numbers, reserves, trades). No clock reads, no environment
// reads, no randomness.
// Iteration is over insertion-ordered maps only, so two runs give byte-identical replies.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  minTrades: number;
  minBuyers: number;
  minNetInflow: bigint;
  minInflowShareOfReserveBps: number;
  accelRatioBps: number;
  nearHighBps: number;
  minRiseBps: number;
  minRealReserve: bigint;
  minAgeSlots: number;
  initialBuy: bigint;
  addBuy: bigint;
  maxAdds: number;
  maxPerCoinCost: bigint;
  minBuyLamports: bigint;
  stopLossBps: number;
  trailingBps: number;
  trailArmBps: number;
  partialTpBps: number;
  partialShareBps: number;
  takeProfitBps: number;
  maxHoldSlots: number;
  reenterCooldownSlots: number;
  slippageBuyBps: number;
  slippageSellBps: number;
  ddHaltBps: number;
  ddFlattenBps: number;
  probeSlot1: number;
  probeSlot2: number;
}

export const PARAMS: Params = {
  windowSlots: 600,
  minTrades: 12,
  minBuyers: 4,
  minNetInflow: 300_000_000n, // 0.3 SOL of net inflow over the window
  minInflowShareOfReserveBps: 200, // net inflow also >= 2% of the real SOL reserve
  accelRatioBps: 12000, // newer-half inflow >= 120% of older-half inflow
  nearHighBps: 9600, // price within 4% of the window high
  minRiseBps: 10300, // price >= 103% of the window's first trade price
  minRealReserve: 30_000_000_000n, // 30 SOL of real reserve: only curves with real size
  minAgeSlots: 120,
  initialBuy: 40_000_000n, // 0.04 SOL: small stakes keep absolute losses tight
  addBuy: 40_000_000n, // 0.04 SOL (unused while maxAdds is 0)
  maxAdds: 0, // pyramiding hurt: adds bought the top of a move that then reversed
  maxPerCoinCost: 150_000_000n, // 0.15 SOL
  minBuyLamports: 12_000_000n, // never open below the 0.01 SOL round-trip bar
  stopLossBps: 2000, // sell when value < 80% of cost: room to run, then cut
  trailingBps: 500, // sell when value < 95% of the best value seen
  trailArmBps: 2000, // the trailing stop only arms once the best value is 20% above cost
  partialTpBps: 600, // bank half the position once value is 6% above cost
  partialShareBps: 5000, // share of the position the partial sale takes
  takeProfitBps: 100000, // no fixed take-profit: the trailing stop rides runners
  maxHoldSlots: 10800,
  reenterCooldownSlots: 600,
  slippageBuyBps: 500,
  slippageSellBps: 800,
  ddHaltBps: 1000, // 10% equity drawdown: stop opening
  ddFlattenBps: 2000, // 20% equity drawdown: sell everything
  probeSlot1: 30000,
  probeSlot2: 60000,
};

interface Flow {
  slot: number;
  signed: bigint; // +SOL on a buy, -SOL on a sell
  user: string;
  priceNum: bigint; // virtual quote reserves (price numerator)
  priceDen: bigint; // virtual token reserves (price denominator)
}

interface CoinState {
  flows: Flow[];
  lastExitSlot: number;
}

interface PosState {
  entrySlot: number;
  bestValue: bigint;
  lastBuyQ: bigint;
  lastBuyT: bigint;
  adds: number;
  partialTaken: boolean;
}

/** Compare two prices a/b vs c/d without floats: true when a/b >= c/d. */
function priceGte(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): boolean {
  return aNum * bDen >= bNum * aDen;
}

/** What selling `tokens` against reserves (vq, vt) would net after curve fees and one tx fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const fee = (q * 95n + 9999n) / 10_000n;
  const creatorFee = (q * 30n + 9999n) / 10_000n;
  const net = q - fee - creatorFee - txFee;
  return net > 0n ? net : 0n;
}

export function createStrategy(p: Params) {
  const coins = new Map<string, CoinState>();
  const positions = new Map<string, PosState>();
  const roundTripped = new Set<string>();
  let firstSlot = -1;
  let peakEquity = 0n;
  let flattening = false;

  function coin(mint: string): CoinState {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { flows: [], lastExitSlot: -1 };
      coins.set(mint, c);
    }
    return c;
  }

  /** Rolling-window stats for one coin at `now`; prunes flows older than the window. */
  function windowStats(c: CoinState, now: number) {
    const cutoff = now - p.windowSlots;
    while (c.flows.length > 0 && c.flows[0]!.slot < cutoff) c.flows.shift();
    let net = 0n;
    let newer = 0n;
    let older = 0n;
    const buyers = new Set<string>();
    let buys = 0;
    let highNum = 0n;
    let highDen = 1n;
    let firstNum = 0n;
    let firstDen = 1n;
    const mid = now - p.windowSlots / 2;
    for (let i = 0; i < c.flows.length; i++) {
      const f = c.flows[i]!;
      net += f.signed;
      if (f.slot >= mid) newer += f.signed;
      else older += f.signed;
      if (f.signed > 0n) {
        buys++;
        buyers.add(f.user);
      }
      if (i === 0) {
        firstNum = f.priceNum;
        firstDen = f.priceDen;
      }
      if (highNum === 0n || priceGte(f.priceNum, f.priceDen, highNum, highDen)) {
        highNum = f.priceNum;
        highDen = f.priceDen;
      }
    }
    return { count: c.flows.length, net, newer, older, buyers: buyers.size, buys, highNum, highDen, firstNum, firstDen };
  }

  /** Entry filters, relaxed by the pace probe when round trips lag behind. The probe
   * also lowers the real-reserve bar: on a short final window few coins ever reach
   * the full bar, and the 20-coin guardrail matters more than the last bit of size. */
  function entryThresholds(elapsed: number) {
    let inflow = p.minNetInflow;
    let buyers = p.minBuyers;
    let nearHigh = p.nearHighBps;
    let minReserve = p.minRealReserve;
    if (roundTripped.size < 20 && elapsed > p.probeSlot2) {
      inflow = inflow / 4n;
      buyers = 2;
      nearHigh = 9200;
      minReserve = 5_000_000_000n;
    } else if (roundTripped.size < 20 && elapsed > p.probeSlot1) {
      inflow = inflow / 2n;
      buyers = 3;
      nearHigh = 9400;
      minReserve = 10_000_000_000n;
    }
    return { inflow, buyers, nearHigh, minReserve };
  }

  function inflowStrong(mint: string, now: number, relaxed: boolean): boolean {
    const curve = coins.get(mint);
    if (curve === undefined) return false;
    const w = windowStats(curve, now);
    if (w.count < p.minTrades) return false;
    const t = entryThresholds(now - firstSlot);
    if (w.net < t.inflow) return false;
    const reserve = curveReserve(mint);
    if (reserve !== null && w.net * 10_000n < reserve * BigInt(p.minInflowShareOfReserveBps)) return false;
    if (w.buyers < t.buyers) return false;
    if (!relaxed) {
      // Acceleration: the newer half of the window must pull in more than the older half.
      if (w.older > 0n && w.newer * 10_000n < w.older * BigInt(p.accelRatioBps)) return false;
      if (w.older <= 0n && w.newer <= 0n) return false;
    }
    return true;
  }

  // The strategy keeps the latest real reserve per coin from the flows' own events is not
  // possible (flows carry virtual reserves only), so this reads the shim's curve table via a
  // hook the caller sets. It is filled in by onBatch before any check runs.
  let curveReserve: (mint: string) => bigint | null = () => null;

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const now = batch.slot;
    const txFee = state.txFeeLamports();
    curveReserve = (mint: string) => {
      const c = state.curves.get(mint);
      return c === undefined ? null : c.real_quote_reserves;
    };

    // --- fold fills into position bookkeeping ---
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const pos = positions.get(f.mint);
        if (pos === undefined) {
          positions.set(f.mint, {
            entrySlot: f.slot,
            bestValue: 0n,
            lastBuyQ: BigInt(f.quote_lamports),
            lastBuyT: BigInt(f.token_amount),
            adds: 0,
            partialTaken: false,
          });
        } else {
          pos.lastBuyQ = BigInt(f.quote_lamports);
          pos.lastBuyT = BigInt(f.token_amount);
          pos.adds += 1;
        }
      } else if (f.side === 'sell') {
        // A partial sale leaves the position open: rescale the best value to
        // the tokens that remain, so the trailing stop keeps working on the rest.
        const pos = positions.get(f.mint);
        const held = state.positions.get(f.mint);
        if (pos !== undefined && held !== undefined) {
          const sold = BigInt(f.token_amount);
          const before = held.token_amount + sold;
          if (before > 0n) pos.bestValue = (pos.bestValue * held.token_amount) / before;
          pos.partialTaken = true;
        }
      }
    }
    // Positions the harness closed (complete / flatten / our sell filled): record the exit.
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) {
        roundTripped.add(mint);
        coin(mint).lastExitSlot = now;
        positions.delete(mint);
      }
    }

    // --- fold this batch's trades into per-coin flows ---
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = coin(e.mint);
      c.flows.push({
        slot: e.slot,
        signed: e.is_buy ? BigInt(e.sol_amount) : -BigInt(e.sol_amount),
        user: e.user,
        priceNum: BigInt(e.virtual_quote_reserves),
        priceDen: BigInt(e.virtual_token_reserves),
      });
    }

    // --- equity + drawdown guard ---
    let equity = state.cash;
    for (const [mint, held] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equity += sellValue(held.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, txFee);
      }
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdownBps = peakEquity > 0n ? Number(((peakEquity - equity) * 10_000n) / peakEquity) : 0;
    const haltBuys = drawdownBps >= p.ddHaltBps;
    if (drawdownBps >= p.ddFlattenBps) flattening = true;

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
      else pendingBuy.add(pend.order.mint);
    }

    // --- exits first: stop-loss, trailing stop, take-profit, hold limit, flatten ---
    for (const [mint, held] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const pos = positions.get(mint);
      const value = sellValue(held.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, txFee);
      if (pos !== undefined && value > pos.bestValue) pos.bestValue = value;
      const cost = held.cost_lamports;
      // Bank half once the position is up by partialTpBps; the rest keeps
      // riding under the trailing stop.
      if (
        !flattening &&
        pos !== undefined &&
        !pos.partialTaken &&
        value * 10_000n >= cost * BigInt(10_000 + p.partialTpBps)
      ) {
        const half = held.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: p.slippageSellBps });
          pendingSell.add(mint);
          continue;
        }
      }
      let exit = flattening;
      if (!exit && pos !== undefined) {
        if (value * 10_000n < cost * BigInt(10_000 - p.stopLossBps)) exit = true;
        // The trailing stop only arms once the position has been in profit by
        // trailArmBps: until then the stop-loss is the only downside exit, so a
        // young position gets room to run to its peak instead of being shaken
        // out by the first few slots of noise.
        else if (
          pos.bestValue * 10_000n >= cost * BigInt(10_000 + p.trailArmBps) &&
          value * 10_000n < pos.bestValue * BigInt(10_000 - p.trailingBps)
        ) exit = true;
        else if (value * 10_000n > cost * BigInt(10_000 + p.takeProfitBps)) exit = true;
        else if (now - pos.entrySlot > p.maxHoldSlots) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: p.slippageSellBps });
        pendingSell.add(mint);
      }
    }

    // --- pyramids: add only into strength, at or above the last buy price ---
    if (!flattening) {
      for (const [mint, held] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingSell.has(mint) || pendingBuy.has(mint)) continue;
        const pos = positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (pos.adds >= p.maxAdds) continue;
        if (held.cost_lamports + p.addBuy > p.maxPerCoinCost) continue;
        if (!priceGte(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.lastBuyQ, pos.lastBuyT)) continue;
        if (!inflowStrong(mint, now, true)) continue;
        let size = p.addBuy;
        const cap = state.maxBuyLamports(mint);
        if (size > cap) size = cap;
        const free = state.freeCashLamports() - txFee;
        if (size > free) size = free;
        if (size < p.minBuyLamports) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.slippageBuyBps });
        pendingBuy.add(mint);
      }
    }

    // --- fresh entries: accelerating buy pressure near the window high ---
    if (!haltBuys && !flattening && state.committedPositionCount() < state.hello.caps.max_open_positions) {
      const t = entryThresholds(now - firstSlot);
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (orders.length >= maxOrders) break;
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.created_slot !== null && now - curve.created_slot < p.minAgeSlots) continue;
        if (curve.real_quote_reserves < t.minReserve) continue;
        const c = coin(mint);
        if (now - c.lastExitSlot < p.reenterCooldownSlots) continue;
        const w = windowStats(c, now);
        if (w.count < p.minTrades) continue;
        if (w.net < t.inflow) continue;
        if (curve.real_quote_reserves > 0n && w.net * 10_000n < curve.real_quote_reserves * BigInt(p.minInflowShareOfReserveBps)) continue;
        if (w.buyers < t.buyers) continue;
        if (w.older > 0n && w.newer * 10_000n < w.older * BigInt(p.accelRatioBps)) continue;
        if (w.older <= 0n && w.newer <= 0n) continue;
        // Price near the window high and up from the window's first trade.
        if (!priceGte(curve.virtual_quote_reserves, curve.virtual_token_reserves, (w.highNum * BigInt(t.nearHigh)) / 10_000n, w.highDen)) continue;
        if (w.firstNum > 0n && !priceGte(curve.virtual_quote_reserves, curve.virtual_token_reserves, (w.firstNum * BigInt(p.minRiseBps)) / 10_000n, w.firstDen)) continue;
        let size = p.initialBuy;
        const cap = state.maxBuyLamports(mint);
        if (size > cap) size = cap;
        const free = state.freeCashLamports() - txFee;
        if (size > free) size = free;
        if (size < p.minBuyLamports) continue;
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.slippageBuyBps });
        pendingBuy.add(mint);
      }
    }

    return orders;
  }

  return { onBatch };
}
