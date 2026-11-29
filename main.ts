// btc-scalp-race: a 1-minute cbBTC scalping bot for make.fun's BTC scalp race.
//
// Strategy (written from scratch for this competition):
//   * An EMA-10 mean-reversion ladder. The bot holds up to nine $100 lots of
//     cbBTC, buying one lot when the latest close falls 13 bps or more below
//     its 10-bar EMA and selling one lot when it rises 13 bps or more above
//     it. Wide bands keep each round trip ahead of the ~15 bps a $100 round
//     trip pays in fees, slippage and pool impact. Signals are single lots:
//     the replay charges every order filling at one open the impact of their
//     sum, so splitting a signal into several $100 orders at the same open
//     would cost what one bigger order would, not what several small ones would.
//   * A fast start: the first three trading bars buy three $100 lots each,
//     so the bot is ~90% invested from the open and captures the drift.
//   * One dedicated $100 "churn" lot, driven by a pace controller: the bot
//     aims for at least one filled order per ten bars, so that any 240-bar
//     stretch (the race window) holds 20+ trades. The churn lot only trades
//     when the market is flat (10-bar range <= 20 bps) and the bot is behind
//     pace, buying at or below the EMA and selling at or above it (or after
//     ten bars), and it never touches the ladder's position.
//   * $100 of cash is always kept in reserve for the churn lot.
//
// Deterministic: no clock, no network, no randomness. Every decision is a
// pure function of the bars seen so far, so two runs on the same data give
// byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- sizes and tuning (all amounts in micro-USDC, 1e6 = $1) -----------------
const LOT = 100_000_000n; // one $100 lot
const START_LOTS = 9; // lots bought in the opening bars
const START_PER_BAR = 3; // lots bought per opening bar
const START_VALUE_CAP = 900_000_000n; // stop starting once the ladder is ~$900
const EMA_LEN = 10; // bars in the mean-reversion reference
const EMA_K_NUM = 2n; // EMA smoothing k = 2 / (EMA_LEN + 1)
const EMA_K_DEN = 11n;
const EMA_SCALE = 1000n; // fixed-point scale for the EMA
const BAND_BPS = 13n; // buy/sell band around the EMA, in basis points
const LOTS_PER_SIGNAL = 1; // lots per band signal (single-lot signals only)
const BAND_CAP_VALUE = 800_000_000n; // ladder value cap before a band buy
const CHURN_RESERVE = 100_000_000n; // cash always kept back for the churn lot
const PACE_BARS = 10; // aim for one trade per this many bars
const CHURN_GAP = 6; // minimum bars between churn trades
const CHURN_MAX_AGE = 10; // bars after which a held churn lot is sold anyway
const FLAT_WIN = 10; // bars in the flatness window
const FLAT_RANGE_BPS = 20n; // max 10-bar range for churn trading, in bps
const REBUILD_LOTS = 4; // churn may also buy when the ladder is this small
const MAX_SLIPPAGE_BPS = 100; // 1% from the latest close, per order

// --- per-run state -----------------------------------------------------------
let symbol = 'CBBTC';
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let ema = 0n; // 10-bar EMA of closes, scaled by EMA_SCALE
const closes: bigint[] = []; // last FLAT_WIN closes, oldest first
let tradingBars = 0; // non-warmup bars with a CBBTC bar
let tradesSent = 0; // orders sent (each counts as one trade)
let lastChurnBar = -1_000_000; // tradingBars at the last churn trade
let churnQty = 0n; // quantity of the dedicated churn lot currently held
let churnAge = 0; // bars since the churn lot's buy filled
let orderCounter = 0;

function nextId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter}`;
}

/** Quantity of the symbol worth `notional` at `close`, rounded up so the value is at least `notional`. */
function qtyFor(notional: bigint, close: bigint): bigint {
  const num = notional * 10n ** BigInt(qtyScale + priceScale);
  const den = close * 10n ** BigInt(quoteScale);
  return (num + den - 1n) / den;
}

/** Value of `qty` at `close`, in micro-USDC. */
function valueOf(qty: bigint, close: bigint): bigint {
  return (qty * close * 10n ** BigInt(quoteScale)) / 10n ** BigInt(qtyScale + priceScale);
}

await runBars({
  onHello(state: BarsState): void {
    const first = state.hello.symbols[0];
    if (first !== undefined) {
      symbol = first.symbol;
      priceScale = first.price_scale;
      qtyScale = first.qty_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold in the fills of the orders sent on the previous batch: they tell
    // us whether the churn lot is held (its buy filled) or closed (its sell filled).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.client_id.startsWith('cb')) churnQty = BigInt(fill.qty);
      else if (fill.client_id.startsWith('cs')) churnQty = 0n;
    }

    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (state.warmingUp) {
      // Warm-up bars build history but are never traded on.
      if (bar !== undefined) {
        const close = BigInt(bar.c);
        ema = ema === 0n ? close * EMA_SCALE : (EMA_K_NUM * close * EMA_SCALE + (EMA_K_DEN - EMA_K_NUM) * ema) / EMA_K_DEN;
        closes.push(close);
        if (closes.length > FLAT_WIN) closes.shift();
      }
      return [];
    }
    if (bar === undefined) return []; // missing minute: no bar, no orders
    tradingBars += 1;

    const close = BigInt(bar.c);
    ema = ema === 0n ? close * EMA_SCALE : (EMA_K_NUM * close * EMA_SCALE + (EMA_K_DEN - EMA_K_NUM) * ema) / EMA_K_DEN;
    closes.push(close);
    if (closes.length > FLAT_WIN) closes.shift();

    const position = state.positions.get(symbol);
    const totalQty = position === undefined ? 0n : BigInt(position.qty);
    const bandQty = totalQty - churnQty > 0n ? totalQty - churnQty : 0n;
    const bandVal = valueOf(bandQty, close);
    const cash = state.cash;
    const orders: OrderInput[] = [];
    let spent = 0n; // buy notional sent in this reply
    const buyLot = (prefix: string): void => {
      orders.push({ side: 'buy', symbol, notional_quote_units: LOT, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId(prefix) });
      spent += LOT;
      tradesSent += 1;
    };

    // Opening bars: buy the ladder up to nine lots, three per bar, keeping
    // $100 cash back as the churn lot's reserve.
    if (tradingBars <= 10 && bandVal < START_VALUE_CAP) {
      let n = START_PER_BAR;
      const byCash = Number((cash - CHURN_RESERVE) / LOT);
      if (byCash < n) n = byCash;
      if (n < 0) n = 0;
      for (let i = 0; i < n; i += 1) buyLot('b');
      return orders;
    }

    // Ladder: buy below the band, sell above it, one lot a signal.
    // close < EMA * (1 - BAND_BPS / 10000), compared in fixed point.
    let bandTraded = false;
    if (close * EMA_SCALE * 10_000n < ema * (10_000n - BAND_BPS) && cash >= 2n * LOT && bandVal <= BAND_CAP_VALUE) {
      let n = LOTS_PER_SIGNAL;
      const byCash = Number((cash - CHURN_RESERVE) / LOT);
      const byCap = Number((BAND_CAP_VALUE + LOT - bandVal) / LOT);
      if (byCash < n) n = byCash;
      if (byCap < n) n = byCap;
      if (n < 0) n = 0;
      for (let i = 0; i < n; i += 1) buyLot('b');
      if (n > 0) bandTraded = true;
    } else if (close * EMA_SCALE * 10_000n > ema * (10_000n + BAND_BPS) && bandVal >= LOT) {
      let n = LOTS_PER_SIGNAL;
      const byVal = Number(bandVal / LOT);
      if (byVal < n) n = byVal;
      let remainingQty = bandQty;
      for (let i = 0; i < n; i += 1) {
        let q = qtyFor(LOT, close);
        if (q > remainingQty) q = remainingQty;
        if (q <= 0n) break;
        orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('s') });
        remainingQty -= q;
        tradesSent += 1;
      }
      if (n > 0) bandTraded = true;
    }

    // Churn lot: one dedicated $100 lot, traded only when flat and behind
    // the pace of one trade per PACE_BARS bars. It never touches the ladder.
    if (churnQty > 0n) churnAge += 1;
    if (!bandTraded && tradingBars - lastChurnBar >= CHURN_GAP && closes.length >= FLAT_WIN) {
      if (tradingBars / PACE_BARS - tradesSent > 0) {
        let hi = closes[0] as bigint;
        let lo = closes[0] as bigint;
        for (const x of closes) {
          if (x > hi) hi = x;
          if (x < lo) lo = x;
        }
        if ((hi - lo) * 10_000n <= close * FLAT_RANGE_BPS) {
          if (churnQty === 0n && cash - spent >= LOT && (close * EMA_SCALE <= ema || bandVal / LOT <= BigInt(REBUILD_LOTS))) {
            buyLot('cb');
            lastChurnBar = tradingBars;
            churnAge = 0;
          } else if (churnQty > 0n && (close * EMA_SCALE >= ema || churnAge >= CHURN_MAX_AGE)) {
            let q = qtyFor(LOT, close);
            if (q > totalQty) q = totalQty;
            if (q > 0n) {
              orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('cs') });
              tradesSent += 1;
              lastChurnBar = tradingBars;
            }
          }
        }
      }
    }
    return orders;
  },
});
