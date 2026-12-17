// Polar Night: a high-beta basket with a basket-level circuit breaker, for the hourly Solana bars replay.
//
// Why this shape: on the dev window (136 hourly bars, every asset down 3-14%) and on its time-reversed and
// price-inverted copies (synthetic uptrends with the same volatility), hourly timing signals (EMA trend,
// cross-sectional momentum, tight stops) lost to their own fees and whipsaw in cold-started 72-bar windows,
// the final phase's length. What held up is the exposure choice: hold the highest-beta names, which beat the
// equal-weight buy-and-hold whenever the market rises, and step to cash only on a real crash.
//
//   1. Beta pick: rank symbols by mean intrabar range (h - l) / c, a volatility estimate available from bar 0,
//      blended with a prior measured on the dev window (PRIOR_RANGE_BPS, weight PRIOR_WEIGHT_BARS), and hold
//      the top BASKET_SIZE at ~25% each (the weight cap), fully invested.
//   2. Two-tranche entry: half the target on the first bar, the rest on the next. Splitting halves each
//      order's pool impact and guarantees the 8 fills the guardrail asks for without any filler trades.
//   3. Circuit breaker: the universe's equal-weight index (closes over their first close) is tracked; when it
//      falls BREAKER_DROP below its running peak the bot sells everything and holds cash, and re-enters (with a
//      fresh beta pick) only after the index rebounds REENTRY_RISE off its trough. An own-equity stop
//      (EQUITY_STOP, from the all-time equity high) sends it to cash for the rest of the run, no re-entry.
//
// Deterministic: no clock, no randomness; float arithmetic only on bar data, in a fixed order.

import { BPS, runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** How many symbols the basket holds (4 x 25% weight cap = fully invested). */
const BASKET_SIZE = 4;
/**
 * Index drawdown from its peak that sends the bot to cash, and the rebound off its trough that lets it back.
 * Set at the centre of the plateau the research sim found (drops of 6-7.5% with rebounds of 2-3% scored
 * alike; 5.5% and 8%+ fell off), not at the dev window's best point.
 */
const BREAKER_DROP = 0.07;
const REENTRY_RISE = 0.025;
/**
 * Own-equity drawdown from the all-time equity high (how the scorer measures max_drawdown) that sends the
 * bot to cash for the rest of the run, whatever the index does: with a fill at the next open after it,
 * that keeps max drawdown inside the 25% guardrail.
 */
const EQUITY_STOP = 0.17;
/** Target weight per holding, under the 25% cap so truncation never trips max_weight. */
const TARGET_WEIGHT_BPS = 2490n;
/** Slippage caps (price incl. impact vs latest close). Buys are patient; breaker sells must get out. */
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 1500;
/** Mean intrabar range (bps) per symbol over the dev window, the beta prior. */
const PRIOR_RANGE_BPS: Record<string, number> = { FARTCOIN: 99, JITOSOL: 63, POPCAT: 98, RAY: 86, SOL: 63, WETH: 57, WIF: 89 };
/** The prior counts as this many bars of live range. */
const PRIOR_WEIGHT_BARS = 24;
/** The guardrail's trade floor (hello carries no guardrails, so it is named here). */
const MIN_TRADES = 8;

interface RangeStat { sum: number; n: number }

const base = new Map<string, number>(); // close per symbol at the first scored batch (or its first bar after), the index's base
const ranges = new Map<string, RangeStat>(); // intrabar range accumulator per symbol (warm-up bars included)
const fresh = new Set<string>(); // symbols with a bar in the current batch
let started = false; // first scored batch seen: breaker state is measured from there, never from warm-up
let invested = true; // breaker state: true = holding the basket, false = in cash
let peak = 1;
let trough = 1;
let basket: string[] = [];
let filled = 0; // our filled orders so far
let equityPeak = 0n; // all-time high equity, never reset, for EQUITY_STOP
let locked = false; // EQUITY_STOP tripped: cash until the end, no re-entry

function observe(batch: Batch): void {
  fresh.clear();
  for (const b of batch.bars) {
    const c = Number(b.c);
    if (!(c > 0)) continue; // a bar with no usable close carries no range and no price
    fresh.add(b.symbol);
    const r = ranges.get(b.symbol) ?? { sum: 0, n: 0 };
    r.sum += (Number(b.h) - Number(b.l)) / c;
    r.n += 1;
    ranges.set(b.symbol, r);
  }
  for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) filled++;
}

/** The universe's equal-weight index: mean of latest close / first close over symbols seen. */
function indexLevel(state: BarsState): number {
  let sum = 0;
  let n = 0;
  for (const { symbol } of state.hello.symbols) {
    const c = state.close(symbol);
    const b0 = base.get(symbol);
    if (c === null || c <= 0n || b0 === undefined) continue;
    sum += Number(c) / b0;
    n++;
  }
  return n === 0 ? 1 : sum / n;
}

/** On the first scored batch, and for any symbol first priced later: set the index base at its current close. */
function setBases(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const c = state.close(symbol);
    if (c !== null && c > 0n && !base.has(symbol)) base.set(symbol, Number(c));
  }
  if (!started) {
    started = true;
    peak = trough = indexLevel(state);
    equityPeak = state.equity;
  }
}

/** The BASKET_SIZE symbols with the highest blended range estimate, those with a bar in this batch first, ties in universe order. */
function pickBasket(state: BarsState): string[] {
  const k = Math.min(BASKET_SIZE, state.hello.caps.max_open_positions);
  const est = (s: string): number => {
    const r = ranges.get(s) ?? { sum: 0, n: 0 };
    const prior = (PRIOR_RANGE_BPS[s] ?? 0) / 10_000;
    return (PRIOR_WEIGHT_BARS * prior + r.sum) / (PRIOR_WEIGHT_BARS + r.n);
  };
  return state.hello.symbols
    .map((s) => s.symbol)
    .filter((s) => state.close(s) !== null)
    .map((s, i) => ({ s, e: est(s), i, f: fresh.has(s) ? 1 : 0 }))
    .sort((a, b) => b.f - a.f || b.e - a.e || a.i - b.i)
    .slice(0, k)
    .map((x) => x.s);
}

function updateBreaker(state: BarsState): void {
  const x = indexLevel(state);
  if (state.equity > equityPeak) equityPeak = state.equity;
  if (Number(state.equity) < Number(equityPeak) * (1 - EQUITY_STOP)) locked = true;
  if (locked) {
    invested = false;
    return;
  }
  if (invested) {
    if (x > peak) peak = x;
    if (x < peak * (1 - BREAKER_DROP)) {
      invested = false;
      trough = x;
    }
  } else {
    if (x < trough) trough = x;
    if (x > trough * (1 + REENTRY_RISE)) {
      invested = true;
      peak = x;
      basket = [];
    }
  }
}

function sellAll(state: BarsState): OrderInput[] {
  return [...state.positions].map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS }));
}

/**
 * Buys toward the basket target, in two tranches by construction: a symbol not held gets half the target
 * (its first buy), a held one below 3/4 of the target is topped up to it. A rejected order is retried on
 * the next bar by the same rule. Each buy is bounded by the weight room and the cash left in this reply.
 */
function buyBasket(state: BarsState): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const full = (state.equity * TARGET_WEIGHT_BPS) / BPS;
  let cash = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of basket) {
    if (!fresh.has(symbol)) continue; // no bar this batch: a buy would chase a stale close
    const held = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    let amount: bigint;
    if (held === 0n) amount = full / 2n;
    else if (held * 4n < full * 3n) amount = full - held;
    else continue;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cash) amount = cash;
    if (amount < minNotional || amount * 10n < full) continue; // skip slivers
    cash -= amount;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }
  return orders;
}

/** Trade floor: if rejections left us short of MIN_TRADES, one small buy into the first basket symbol that admits it. */
function tradeFloor(state: BarsState): OrderInput[] {
  if (filled >= MIN_TRADES) return [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const amount = minNotional * 5n;
  for (const symbol of basket) {
    if (fresh.has(symbol) && state.cash >= amount && state.weightRoom(symbol) >= amount) {
      return [{ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS }];
    }
  }
  return [];
}

await runBars({
  onBatch(state, batch) {
    observe(batch);
    if (state.warmingUp) return [];
    setBases(state);
    updateBreaker(state);
    let orders: OrderInput[];
    if (!invested) {
      orders = sellAll(state);
    } else {
      if (basket.length === 0) basket = pickBasket(state);
      // Sell anything held outside the basket (possible after a re-pick) alongside the buys: an unsellable
      // stray never blocks the others. Its proceeds only fund later bars.
      const strays = sellAll(state).filter((o) => !basket.includes(o.symbol));
      const buys = buyBasket(state);
      orders = [...strays, ...buys];
      if (orders.length === 0) orders = tradeFloor(state);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
