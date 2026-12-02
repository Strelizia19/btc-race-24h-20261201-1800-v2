// Dip Hunter v2 — buy-the-dip + take-profit bot for btc-race-24h-20261201-1800.
//
// Strategy (long only, one symbol CBBTC, one position at a time):
//   - Entry: the close has fallen DIP_PCT or more below the highest close of the
//     last LOOKBACK bars (a genuine dip off a recent high, never a buy at the top
//     after a sharp run-up). Full cash is deployed on each entry.
//   - Exit: every position carries a take-profit at TP_PCT above its fill price
//     and a hard stop at SL_PCT below it, checked on every close; whichever is
//     touched first sells the whole position. A position that drifts sideways is
//     also closed after TIME_EXIT_BARS bars, so capital is never parked in a dead
//     trade while the window runs out.
//   - No new entries in the last NO_ENTRY_BARS bars of the window, so a fresh
//     position cannot be stranded at the final flatten.
//   - Deterministic: plain float64 arithmetic over the closes seen so far, no
//     randomness, no clock, no network, no files outside this repository.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Window is 24h of 1-minute bars. */
const WINDOW_BARS = 1440;
/** Dip: close at least this far below the highest close of the last LOOKBACK bars. */
const DIP_PCT = 0.007;
/** Bars of close history the dip is measured against. */
const LOOKBACK = 90;
/** Take-profit above the position's fill price. */
const TP_PCT = 0.025;
/** Hard stop below the position's fill price. */
const SL_PCT = 0.02;
/** Close a drifting position after this many bars even if neither TP nor SL hit. */
const TIME_EXIT_BARS = 240;
/** Do not open a new position this close to the end of the window. */
const NO_ENTRY_BARS = 240;
/** Slippage cap on every order, in bps (fills only move ~9 bps off the open). */
const MAX_SLIPPAGE_BPS = 200;

const closes: number[] = [];
/** Fill price (USDC) of the open position, or null when flat. */
let entryPrice: number | null = null;
/** Scored-bar index at which the open position was filled, or -1 when flat. */
let entryBar = -1;

function priceOf(bar: Bar): number {
  // price_scale is 5 for CBBTC (see hello.symbols), so raw / 1e5 is USDC.
  return Number(bar.c) / 100000;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(priceOf(bar));

    // Track fills: a filled buy sets the entry price/bar, a filled sell clears it.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        entryPrice = Number(fill.price) / 100000;
        entryBar = state.seq - state.warmupBars;
      } else {
        entryPrice = null;
        entryBar = -1;
      }
    }

    if (state.warmingUp || bar === undefined) return [];
    const held = state.positions.get(SYMBOL);
    const close = closes[closes.length - 1]!;
    // Guard: a corrupt bar must never drive an order.
    if (!Number.isFinite(close) || close <= 0) return [];
    const scoredBar = state.seq - state.warmupBars;

    // --- Exit: TP / hard stop / time exit, whole position. ---
    if (held !== undefined && held.qty > 0n) {
      const px = entryPrice ?? close;
      const shouldExit =
        close >= px * (1 + TP_PCT) ||
        close <= px * (1 - SL_PCT) ||
        (entryBar >= 0 && scoredBar - entryBar >= TIME_EXIT_BARS);
      if (shouldExit) {
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      return [];
    }

    // --- Entry: dip off the recent high, and not in the final stretch. ---
    if (closes.length < LOOKBACK) return [];
    if (scoredBar > WINDOW_BARS - 1 - NO_ENTRY_BARS) return [];
    if (state.cash < BigInt(state.hello.fees.min_notional_quote_units)) return [];

    let high = -Infinity;
    for (let i = closes.length - LOOKBACK; i < closes.length; i++) {
      if (closes[i]! > high) high = closes[i]!;
    }
    if ((high - close) / high < DIP_PCT) return [];

    let spend = state.cash;
    const room = state.weightRoom(SYMBOL);
    if (spend > room) spend = room;
    if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
  },
});
