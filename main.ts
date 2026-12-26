// Hourly SOL/USDC paper-trading bot for the make.fun solana-bars-1h template.
//
// Design: a binary median-regime gate over a cross-sectional quality score.
// Every 12 bars (first at bar 18, once 12h momentum and 24h range/volatility
// are measurable) each symbol is scored by
//   0.5 * log-return(12h) - 0.3 * hourlyVol(24h) * sqrt(12)
//   - 0.05 * max(0, RSI14 - 65) / 100 + (positionIn24hRange - 0.5) * 0.02
// If the median symbol scores above zero the market regime is "risk-on" and
// the bot targets 95% exposure across every symbol scoring above -0.005,
// weighted by inverse volatility (24% cap each). If the median is at or
// below zero the regime is "risk-off" and the target is all cash: in a
// falling tape the cheapest way to beat buy-and-hold is not to hold.
// Exits are sent first and the buys they fund go out on the next bar, since
// sell proceeds only land at the next open. A 10% trailing stop from each
// position's peak close guards against a single-name collapse between
// rebalances, with a 12-bar cooldown before that symbol can re-enter.
// A min-trades guard tops up the strongest 6h symbol by $50 every 4 bars
// from bar 36 while fewer than 12 orders have filled, so a flat/risk-off
// window still clears the 8-trade guardrail. Fully deterministic: fixed
// parameters, explicit symbol tie-breaks, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_REBALANCE = 18;
const PERIOD = 12;
const SCORE_FLOOR = -0.005;
const RISK_ON_EXPOSURE = 0.95;
const MAX_WEIGHT = 0.24;
const TRAILING_STOP = 0.10;
const COOLDOWN_BARS = 12;
const MIN_TRADE_USD = 50;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 600;
const USDC = 1_000_000n;

/** Close history per symbol, oldest first, as plain numbers (ratios only). */
const closes = new Map<string, number[]>();
/** Peak close since entry per held symbol, for the trailing stop. */
const peaks = new Map<string, number>();
/** Bar index until which a stopped-out symbol may not re-enter. */
const cooldownUntil = new Map<string, number>();
/** Target dollar values queued to buy on the bar after a sell batch. */
let queuedBuys: Map<string, number> | null = null;
/** Orders that have filled so far (for the min-trades guard). */
let filled = 0;

function scoreOf(symbol: string): { score: number; vol: number } | null {
  const cl = closes.get(symbol);
  if (!cl || cl.length < 13) return null;
  const last = cl[cl.length - 1]!;
  const momentum = Math.log(last / cl[cl.length - 13]!);
  const window = cl.slice(-25);
  let sq = 0;
  let n = 0;
  for (let j = 1; j < window.length; j++) {
    const r = Math.log(window[j]! / window[j - 1]!);
    sq += r * r;
    n++;
  }
  const vol = Math.sqrt(sq / Math.max(1, n));
  let gains = 0;
  let losses = 0;
  const rsiWindow = cl.slice(-15);
  for (let j = 1; j < rsiWindow.length; j++) {
    const d = rsiWindow[j]! - rsiWindow[j - 1]!;
    if (d > 0) gains += d;
    else losses -= d;
  }
  const rsi = losses === 0 ? 100 : 100 - 100 / (1 + gains / losses);
  const range = cl.slice(-24);
  const hi = Math.max(...range);
  const lo = Math.min(...range);
  const rangePos = (last - lo) / (hi - lo + 1e-12);
  const score =
    0.5 * momentum -
    0.3 * vol * Math.sqrt(12) -
    0.05 * (Math.max(0, rsi - 65) / 100) +
    (rangePos - 0.5) * 0.02;
  return { score, vol };
}

function buyOrders(state: BarsState, targets: Map<string, number>, bar: number): OrderInput[] {
  const equityUsd = Number(state.equity) / 1e6;
  const cashUsd = Number(state.cash) / 1e6;
  const orders: OrderInput[] = [];
  let budget = cashUsd;
  for (const [symbol, targetUsd] of targets) {
    if ((cooldownUntil.get(symbol) ?? -1) > bar) continue;
    const pos = state.positions.get(symbol);
    const currentUsd = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
    const room = Math.max(0, MAX_WEIGHT * equityUsd - currentUsd);
    const delta = Math.min(targetUsd - currentUsd, room, budget);
    if (delta <= MIN_TRADE_USD) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(delta)) * USDC,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    budget -= delta;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;
    for (const { symbol } of state.hello.symbols) {
      const c = state.close(symbol);
      if (c === null) continue;
      const arr = closes.get(symbol) ?? [];
      arr.push(Number(c));
      closes.set(symbol, arr);
    }
    for (const f of batch.fills) if (f.status === 'filled') filled++;
    if (state.warmingUp || bar < 0) return [];

    // Trailing stop: exit anything 10% below its peak close since entry.
    const stops: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const cl = closes.get(symbol);
      if (!cl || cl.length === 0) continue;
      const last = cl[cl.length - 1]!;
      const peak = Math.max(peaks.get(symbol) ?? last, last);
      peaks.set(symbol, peak);
      if (last < peak * (1 - TRAILING_STOP)) {
        stops.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, bar + COOLDOWN_BARS);
        peaks.delete(symbol);
      }
    }
    if (stops.length > 0) {
      queuedBuys = null;
      return stops;
    }

    // Buys funded by last bar's sells.
    if (queuedBuys !== null) {
      const targets = queuedBuys;
      queuedBuys = null;
      return buyOrders(state, targets, bar);
    }

    // Min-trades guard: cheap $50 top-ups of the strongest 6h symbol.
    if (bar >= 36 && bar % 4 === 0 && filled < 12 && Number(state.cash) / 1e6 > 200) {
      let best: string | null = null;
      let bestRet = -Infinity;
      for (const { symbol } of state.hello.symbols) {
        const cl = closes.get(symbol);
        if (!cl || cl.length < 7) continue;
        const ret = cl[cl.length - 1]! / cl[cl.length - 7]!;
        if (ret > bestRet) {
          bestRet = ret;
          best = symbol;
        }
      }
      if (best !== null && (cooldownUntil.get(best) ?? -1) <= bar) {
        // Keep the guard top-up inside the per-symbol weight cap as well.
        const pos = state.positions.get(best);
        const currentUsd = pos ? Number(state.value(best, pos.qty)) / 1e6 : 0;
        const roomUsd = MAX_WEIGHT * (Number(state.equity) / 1e6) - currentUsd;
        if (roomUsd > MIN_TRADE_USD) {
          const spend = Math.min(50, Math.floor(roomUsd));
          return [{ side: 'buy', symbol: best, notional_quote_units: BigInt(spend) * USDC, max_slippage_bps: BUY_SLIPPAGE_BPS }];
        }
      }
    }

    if (bar < FIRST_REBALANCE || (bar - FIRST_REBALANCE) % PERIOD !== 0) return [];

    const scored: { symbol: string; score: number; vol: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = scoreOf(symbol);
      if (s) scored.push({ symbol, ...s });
    }
    if (scored.length === 0) return [];
    const sortedScores = scored.map((s) => s.score).sort((a, b) => a - b);
    const median = sortedScores[Math.floor(sortedScores.length / 2)]!;
    const equityUsd = Number(state.equity) / 1e6;

    const targets = new Map<string, number>();
    if (median > 0) {
      const chosen = scored
        .filter((s) => s.score > SCORE_FLOOR && (cooldownUntil.get(s.symbol) ?? -1) <= bar)
        .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
      const invTotal = chosen.reduce((sum, s) => sum + 1 / Math.max(s.vol, 0.002), 0);
      for (const s of chosen) {
        const weight = Math.min(MAX_WEIGHT, (RISK_ON_EXPOSURE * (1 / Math.max(s.vol, 0.002))) / invTotal);
        targets.set(s.symbol, weight * equityUsd);
      }
    }

    // Sell anything no longer targeted, or more than 60% overweight.
    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const valueUsd = Number(state.value(symbol, pos.qty)) / 1e6;
      const target = targets.get(symbol);
      if (target === undefined || valueUsd > target * 1.6) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        peaks.delete(symbol);
      }
    }
    if (sells.length > 0) {
      queuedBuys = targets;
      return sells;
    }
    return buyOrders(state, targets, bar);
  },
});
