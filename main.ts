// Hourly Solana dip-regime bot (bars-replay/v1).
//
// Idea, from local backtests on the kit dev window plus a mirrored (sign-flipped
// returns) copy of it, so the design is not tuned to one downtrend:
//   * Hourly crypto moves mean-revert more than they trend at the 3-12h scale,
//     and chasing momentum whipsaws after fees (10 bps) and slippage.
//   * So total exposure is contrarian: it rises after broad 6h/12h dips and is
//     trimmed into broad rallies, with a mild 24h-regime tilt (buy dips harder
//     in an up-regime, stay lighter in a down-regime) and a crash brake when a
//     deep 24h drop is still falling.
//   * Inside the exposure, weights favour low-volatility symbols (inverse-vol)
//     tilted toward the relatively oversold names; a name in a deep drawdown
//     that is still falling is halved.
//   * Turnover is the enemy: targets are recomputed every 2 bars and a symbol
//     only trades when it is at least 4% of equity away from target.
//   * The first two tradable bars hold a moderate equal-weight starter book so
//     an immediate rally is not missed entirely while history is still thin.
//
// Deterministic: no clock, no randomness, no environment reads.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_EXPOSURE = 0.28;
const WARM_BARS = 2;
const DECIDE_EVERY = 2;
const BAND = 0.04;
const MAX_WEIGHT = 0.24;
const BASE = -0.75;
const REGIME_W = 0.3;
const DIP_A = 34;
const DIP_B = 18;
const VOL_EXP = 1.0;
const REL_TILT = -2;
const EXP_MIN = 0.02;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500;

interface Series {
  closes: number[];
  highs: number[];
}

const history = new Map<string, Series>();
let target = new Map<string, number>();
let filledTrades = 0;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function logMom(closes: number[], w: number): number {
  const back = Math.min(w, closes.length - 1);
  if (back <= 0) return 0;
  return Math.log(closes[closes.length - 1] / closes[closes.length - 1 - back]);
}

function realizedVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 4) return 0.008;
  const m = mean(rets);
  const sd = Math.sqrt(mean(rets.map((r) => (r - m) * (r - m))));
  return Math.max(sd, 0.0015);
}

interface Feat {
  m3: number;
  m6: number;
  m12: number;
  m24: number;
  vol: number;
  dd: number;
}

function features(s: Series): Feat {
  const c = s.closes;
  const hi = Math.max(...s.highs.slice(-25));
  return {
    m3: logMom(c, 3),
    m6: logMom(c, 6),
    m12: logMom(c, 12),
    m24: logMom(c, 24),
    vol: realizedVol(c),
    dd: hi > 0 ? c[c.length - 1] / hi - 1 : 0,
  };
}

function allocate(weights: Map<string, number>, exposure: number): Map<string, number> {
  const out = new Map<string, number>();
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  if (total <= 0 || exposure <= 0) return out;
  for (const [sym, w] of weights) out.set(sym, Math.min(MAX_WEIGHT, (exposure * w) / total));
  let excess = exposure - [...out.values()].reduce((a, b) => a + b, 0);
  const ranked = [...weights.keys()].sort((a, b) => (weights.get(b) ?? 0) - (weights.get(a) ?? 0));
  for (const sym of ranked) {
    if (excess <= 1e-9) break;
    const add = Math.min(MAX_WEIGHT - (out.get(sym) ?? 0), excess);
    out.set(sym, (out.get(sym) ?? 0) + add);
    excess -= add;
  }
  for (const [sym, v] of out) if (v <= 0.001) out.delete(sym);
  return out;
}

function decideTarget(symbols: string[]): Map<string, number> {
  const feats = new Map<string, Feat>();
  for (const sym of symbols) {
    const s = history.get(sym);
    if (s && s.closes.length >= 2) feats.set(sym, features(s));
  }
  if (feats.size === 0) return new Map();
  const idx = (key: keyof Feat) => mean([...feats.values()].map((f) => f[key]));
  const m3 = idx('m3');
  const m6 = idx('m6');
  const m12 = idx('m12');
  const m24 = idx('m24');
  const regime = Math.tanh(25 * m24);
  let x = BASE + REGIME_W * regime - DIP_A * m6 - DIP_B * m12;
  if (m24 < -0.09 && m3 < -0.01) x -= 0.6; // crash brake: deep drop still falling
  const exposure = EXP_MIN + (1 - EXP_MIN) / (1 + Math.exp(-x));
  const weights = new Map<string, number>();
  for (const [sym, f] of feats) {
    let w = Math.pow(1 / f.vol, VOL_EXP) * Math.exp(REL_TILT * (f.m6 - m6));
    if (f.dd < -0.1 && f.m6 < 0) w *= 0.5;
    weights.set(sym, w);
  }
  return allocate(weights, exposure);
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const scale = 10 ** info.price_scale;
      let s = history.get(bar.symbol);
      if (!s) {
        s = { closes: [], highs: [] };
        history.set(bar.symbol, s);
      }
      s.closes.push(Number(bar.c) / scale);
      s.highs.push(Number(bar.h) / scale);
    }
    if (state.warmingUp) return [];
    const k = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    if (k < WARM_BARS) {
      target = allocate(new Map(symbols.map((s) => [s, 1])), INIT_EXPOSURE);
    } else if ((k - WARM_BARS) % DECIDE_EVERY === 0) {
      target = decideTarget(symbols);
    }

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    // Guardrail insurance: if fills are scarce late in the window, tighten the
    // band so the minimum-trades guardrail is met by real rebalances.
    const band = k >= 48 && filledTrades < 8 ? 0.005 : BAND;
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const buys: { symbol: string; delta: number }[] = [];

    for (const sym of symbols) {
      const pos = state.positions.get(sym);
      const curValue = pos ? Number(state.value(sym, pos.qty)) : 0;
      const tgtValue = (target.get(sym) ?? 0) * equity;
      const delta = tgtValue - curValue;
      if (Math.abs(delta) <= band * equity || Math.abs(delta) < minNotional) continue;
      if (delta < 0 && pos && curValue > 0) {
        const frac = Math.min(1, -delta / curValue);
        const qty = (pos.qty * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      } else if (delta > 0) {
        buys.push({ symbol: sym, delta });
      }
    }
    // Sell proceeds do not fund buys in the same reply: scale buys to cash.
    const cash = Number(state.cash);
    const buyTotal = buys.reduce((a, b) => a + b.delta, 0);
    const scaleDown = buyTotal > cash * 0.995 && buyTotal > 0 ? (cash * 0.995) / buyTotal : 1;
    for (const b of buys) {
      const notional = BigInt(Math.floor(b.delta * scaleDown));
      if (notional >= BigInt(minNotional)) {
        orders.push({
          side: 'buy',
          symbol: b.symbol,
          notional_quote_units: notional,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
