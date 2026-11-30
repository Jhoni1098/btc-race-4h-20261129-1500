// BTC 4h scalp race bot — fast momentum entry with a ladder scale-out,
// long-only, one position at a time.
//
// Why this shape: this is a SCALP race, not a 24h trend race. The race
// window is only 240 one-minute bars, and an entry only meets the bar
// with at least 20 trades there, every buy at least $100 — so the bot is
// built to cycle. It enters on a short 5-bar momentum burst (+0.20%),
// then scales OUT in quarters: one quarter at +0.20%, +0.30%, +0.45%
// and the last quarter at +0.60% above the entry close, banking each leg
// as the burst extends and re-entering on the next burst. A round trip
// at the 45%-of-cash size costs roughly 16 bps (4 bps fee + 2 bps
// slippage + ~2 bps of constant-product impact each way), so every rung
// is sized to clear that; a tight 0.25% trailing stop and a 1.00% hard
// stop keep a failed burst small. It stays in cash through the chop,
// which is how it survives a flat window: cash earns nothing, but it
// also loses nothing.
//
// Every order the bot sends is a real decision on that bar's close —
// at most one order per batch, never split fills: the ladder's four
// sells land on four different bars at four different prices, each a
// genuine exit of part of the position.
//
// All tunable values are constants at the top, in basis points unless
// noted, so a variant is a one-line change. Deterministic: integer
// (BigInt) math only, no clock, no environment, no Math.random.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters
/** Lookback window, in bars, for the momentum return: 5 minutes. */
const W_BARS = 5;
/** Enter when the W-bar return is at least this (bps): +0.20%. */
const UP_BPS = 20;
/** Hard exit when the W-bar return falls to this (bps): -0.20%. */
const DOWN_BPS = -20;
/** Trailing stop (bps): sell everything when the close falls this far
 *  below the peak close since entry: 0.25%. */
const TRAIL_BPS = 25;
/** Hard stop (bps): sell everything when the close falls this far below
 *  the entry close: 1.00%. */
const STOP_BPS = 100;
/** Take-profit ladder (bps above the entry close): sell one quarter of
 *  the entry quantity at each rung; the last rung sells the rest. */
const TP_LADDER_BPS = [20, 30, 45, 60];
/** Fraction of cash deployed per entry (bps of cash): 4500 = 45%, about
 *  $450 — so each quarter is about $112, above this race's $100 minimum
 *  buy and minimum sell. */
const SIZE_BPS = 4500;
/** Slippage cap on every order (bps): wide open, so a gap never rejects. */
const MAX_SLIPPAGE_BPS = 10000;
/** Minimum sell value (quote units): this race refuses a sell under
 *  $100 unless it empties the position, so a rung that fell under it
 *  sells the whole remainder instead. */
const MIN_SELL_QUOTE_UNITS = 100_000_000n;

const SYMBOL = 'CBBTC';
const BPS = 10000n;

// ---------------------------------------------------------------- state
/** Every close seen so far, raw (price_scale 5), oldest first. */
const closes: bigint[] = [];
/** Close of the bar on which the current position was opened (0 when flat). */
let entryClose = 0n;
/** Highest close since the current position was opened (0 when flat). */
let peakClose = 0n;
/** Quantity held when the current position was opened (0 until the buy
 *  fill lands, read back from the account on the next batch). */
let entryQty = 0n;
/** How many ladder rungs have already been sold (0..TP_LADDER_BPS.length). */
let rung = 0;

/** True when the W-bar return clears `thresholdBps` (signed). */
function returnClears(thresholdBps: number): boolean {
  if (closes.length <= W_BARS) return false;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - W_BARS];
  const threshold = BPS + BigInt(thresholdBps);
  // now / then >= threshold / 10000  <=>  now * 10000 >= then * threshold
  return now * BPS >= then * threshold;
}

/** True when the latest close has fallen `bps` below `reference`. */
function fellBelow(reference: bigint, bps: number): boolean {
  if (reference === 0n || closes.length === 0) return false;
  const now = closes[closes.length - 1];
  return now * BPS < reference * (BPS - BigInt(bps));
}

/** True when the latest close has risen `bps` above `reference`. */
function roseAbove(reference: bigint, bps: number): boolean {
  if (reference === 0n || closes.length === 0) return false;
  const now = closes[closes.length - 1];
  return now * BPS > reference * (BPS + BigInt(bps));
}

/** Quote value of `qty` at `price` (the shim's value math, inlined). */
function quoteValue(qty: bigint, price: bigint): bigint {
  // qty_scale 8, price_scale 5, quote_scale 6:
  // value = qty * price * 10^6 / 10^(8+5).
  return (qty * price * 1_000_000n) / 10n ** 13n;
}

/** Reset the per-position state after the position is fully closed. */
function resetPosition(): void {
  entryClose = 0n;
  peakClose = 0n;
  entryQty = 0n;
  rung = 0;
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    const close = state.close(SYMBOL);
    if (close === null) return [];
    closes.push(close);

    // Warm-up batches (if any) seed the lookback but never trade: the
    // replay would reject every order decided on one.
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    if (!held) {
      if (returnClears(UP_BPS)) {
        const notional = (state.cash * BigInt(SIZE_BPS)) / BPS;
        if (notional < MIN_SELL_QUOTE_UNITS) return [];
        entryClose = close;
        peakClose = close;
        entryQty = 0n;
        rung = 0;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Holding: the buy fill landed, so the entry quantity is known now.
    if (entryQty === 0n) entryQty = held.qty;
    const qty = held.qty;

    // Update the peak, then check exits: hard exits sell everything.
    if (close > peakClose) peakClose = close;
    if (downReturn() || fellBelow(entryClose, STOP_BPS) || fellBelow(peakClose, TRAIL_BPS)) {
      resetPosition();
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // Ladder: sell one quarter at each rung above the entry close.
    if (rung < TP_LADDER_BPS.length && roseAbove(entryClose, TP_LADDER_BPS[rung])) {
      const lastRung = rung === TP_LADDER_BPS.length - 1;
      rung += 1;
      if (lastRung) {
        resetPosition();
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      const rungQty = entryQty / BigInt(TP_LADDER_BPS.length);
      if (rungQty <= 0n || rungQty >= qty || quoteValue(rungQty, close) < MIN_SELL_QUOTE_UNITS) {
        // A rung too small to sell on its own (or worth under the $100
        // floor after a fall) exits the whole remainder instead: selling
        // everything is always allowed, whatever its value.
        resetPosition();
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [{ side: 'sell', symbol: SYMBOL, qty: rungQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});

/** True when the W-bar return is at or below DOWN_BPS. */
function downReturn(): boolean {
  if (closes.length <= W_BARS) return false;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - W_BARS];
  return now * BPS <= then * (BPS + BigInt(DOWN_BPS));
}
