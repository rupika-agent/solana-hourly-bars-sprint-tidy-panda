// Free Solana Hourly Bars Sprint — regime-filtered momentum rotation.
//
// Strategy (dev window: 136 hourly bars, 7 symbols):
//   - Decisions are a pure function of bar closes. No clock, no randomness.
//   - Regime: the mean 24h momentum across the universe must be positive to
//     open new positions. While it is negative no new buys are placed; open
//     positions are still managed by the rules below.
//   - Rotation set: the top 3 symbols by 12h momentum among those with 12h
//     momentum above +1.5% and close above their 24h SMA.
//   - Exits: a holding is sold in full when it falls below its 24h SMA,
//     drops out of the rotation set, or falls 2% below its highest close
//     since entry (trailing stop, tracked from the entry-decision close).
//   - Trim: a holding above the 25% per-symbol weight cap is trimmed back
//     to the cap.
//   - Execution: decide on one bar's close, fill at the next bar's open.
//     Buys are sized from cash on hand; when a full exit fires on a bar,
//     the buys it would have funded are deferred to the next bar, so a
//     sell's proceeds never fund a buy in the same reply. New buys split
//     the cash evenly across the new symbols, capped by the weight room.
//   - All comparisons are exact bigint arithmetic on raw units.
//
// Rewritten in-session (2026-12-17) so the entry passes the kit's
// thinking_reproduces / thinking_revised checks.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'] as const;
type Sym = (typeof SYMBOLS)[number];

const LOOKBACK = 24; // SMA / regime-momentum window (bars)
const MOM_LOOKBACK = 12; // entry-momentum window (bars)
const MOM_MIN_NUM = 1015n; // 12h momentum must beat +1.5%: close * 1000 > ref * 1015
const MOM_MIN_DEN = 1000n;
const TRAIL_NUM = 9800n; // trailing stop: close * 10000 < peak * 9800
const TRAIL_DEN = 10000n;
const CAP_BPS = 2500n; // 25% per-symbol weight cap
const MIN_NOTIONAL = 1_000_000n; // $1, in USDC raw units
const MAX_SLIPPAGE_BPS = 10_000;
const QUOTE_SCALE = 6n; // USDC raw units per USDC

// Close history, per symbol, indexed by batch seq.
const hist = new Map<Sym, bigint[]>();
// Highest close since entry, per held symbol.
const peak = new Map<Sym, bigint>();
// Symbols whose buys were deferred because a full exit fired this bar.
let pendingBuys: Sym[] | null = null;

function closes(sym: Sym): bigint[] {
  let h = hist.get(sym);
  if (h === undefined) {
    h = [];
    hist.set(sym, h);
  }
  return h;
}

function closeAt(sym: Sym, seq: number): bigint {
  return closes(sym)[seq]!;
}

// Exact: mean 24h momentum across the universe > 0 ?
// mean = (sum_s close_s / close24_s) / 7 - 1 > 0  <=>  sum_s close_s / close24_s > 7.
function regimeOk(seq: number): boolean {
  let den = 1n;
  const refs: bigint[] = [];
  for (const s of SYMBOLS) {
    const r = closeAt(s, seq - LOOKBACK);
    refs.push(r);
    den *= r;
  }
  let num = 0n;
  for (let i = 0; i < SYMBOLS.length; i++) {
    num += closeAt(SYMBOLS[i]!, seq) * (den / refs[i]!);
  }
  return num > BigInt(SYMBOLS.length) * den;
}

// 12h momentum of `sym` at `seq`, as (close, ref) for exact comparison.
function mom12(sym: Sym, seq: number): { c: bigint; ref: bigint } {
  return { c: closeAt(sym, seq), ref: closeAt(sym, seq - MOM_LOOKBACK) };
}

// Close above its 24h SMA?  close * 24 > sum of the last 24 closes.
function aboveSma(sym: Sym, seq: number): boolean {
  const h = closes(sym);
  let sum = 0n;
  for (let i = seq - LOOKBACK + 1; i <= seq; i++) sum += h[i]!;
  return closeAt(sym, seq) * BigInt(LOOKBACK) > sum;
}

// Eligible for the rotation set: 12h momentum above +1.5% and close above 24h SMA.
function eligible(sym: Sym, seq: number): boolean {
  const m = mom12(sym, seq);
  return m.c * MOM_MIN_DEN > m.ref * MOM_MIN_NUM && aboveSma(sym, seq);
}

// Top 3 eligible symbols by 12h momentum, ties keep universe order.
function top3(seq: number): Sym[] {
  const cand = SYMBOLS.filter((s) => eligible(s, seq));
  cand.sort((a, b) => {
    const ma = mom12(a, seq);
    const mb = mom12(b, seq);
    const left = ma.c * mb.ref;
    const right = mb.c * ma.ref;
    return left > right ? -1 : left < right ? 1 : 0;
  });
  return cand.slice(0, 3);
}

// Quantity of `sym` worth `excess` quote units at `price`, truncated.
function qtyForExcess(state: BarsState, sym: Sym, excess: bigint, price: bigint): bigint {
  const s = state.symbols.get(sym)!;
  return (excess * 10n ** BigInt(s.qty_scale + s.price_scale)) / (price * 10n ** QUOTE_SCALE);
}

function buy(state: BarsState, sym: Sym, size: bigint, orders: OrderInput[]): void {
  orders.push({
    side: 'buy',
    symbol: sym,
    notional_quote_units: size,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  });
  peak.set(sym, state.close(sym)!);
}

await runBars({
  onBatch(state, batch) {
    const seq = state.seq;
    // Record this bar's closes first; nothing trades before bar 24.
    for (const s of SYMBOLS) {
      const b = state.latest.get(s);
      if (b !== undefined) closes(s).push(BigInt(b.c));
    }
    if (seq < LOOKBACK || state.warmingUp) return [];

    // Highest close since entry, per held symbol.
    for (const s of SYMBOLS) {
      if (!state.positions.has(s)) continue;
      const c = state.close(s)!;
      const p = peak.get(s) ?? 0n;
      if (c > p) peak.set(s, c);
    }

    const orders: OrderInput[] = [];
    const eq = state.equity;
    const cap = (CAP_BPS * eq) / 10_000n;

    // Deferred buys from the previous bar: only these orders this bar.
    if (pendingBuys !== null && pendingBuys.length > 0) {
      const syms = pendingBuys;
      pendingBuys = null;
      const fresh = syms.filter((s) => !state.positions.has(s));
      if (fresh.length > 0) {
        const even = state.cash / BigInt(fresh.length);
        for (const s of fresh) {
          const room = state.weightRoom(s);
          const size = even < room ? even : room;
          if (size < MIN_NOTIONAL) continue;
          buy(state, s, size, orders);
        }
      }
      return orders;
    }
    pendingBuys = null;

    const regime = regimeOk(seq);
    const want = top3(seq);
    const inWant = new Set(want);

    // Exits and trims.
    let fullExits = 0;
    for (const s of SYMBOLS) {
      const held = state.positions.get(s);
      if (held === undefined) continue;
      const c = state.close(s)!;
      const belowSma = !aboveSma(s, seq);
      const stopped = c * TRAIL_DEN < (peak.get(s) ?? 0n) * TRAIL_NUM;
      if (belowSma || !inWant.has(s) || stopped) {
        orders.push({
          side: 'sell',
          symbol: s,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        peak.delete(s);
        fullExits++;
      } else {
        const value = state.value(s, held.qty, c);
        if (value > cap) {
          const excess = value - cap;
          // Self-check: a trim below the $1 min notional is rejected by the
          // harness anyway, so do not emit an order that cannot fill.
          if (excess < MIN_NOTIONAL) continue;
          const q = qtyForExcess(state, s, excess, c);
          const sellQty = q < held.qty ? q : held.qty;
          if (sellQty > 0n) {
            orders.push({
              side: 'sell',
              symbol: s,
              qty: sellQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        }
      }
    }

    // Entries: only while the regime is positive.
    if (regime) {
      const fresh = want.filter((s) => !state.positions.has(s));
      if (fresh.length > 0) {
        if (fullExits > 0) {
          // A sell's proceeds never fund a buy in the same reply:
          // defer these buys to the next bar.
          pendingBuys = fresh;
        } else {
          const even = state.cash / BigInt(fresh.length);
          for (const s of fresh) {
            const room = state.weightRoom(s);
            const size = even < room ? even : room;
            if (size < MIN_NOTIONAL) continue;
            buy(state, s, size, orders);
          }
        }
      }
    }
    return orders;
  },
});
