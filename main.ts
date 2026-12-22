// Solana momentum rotation bot for the make.fun bars-replay/v1 protocol.
//
// Idea: every twelve hourly bars, rank the universe by volatility-adjusted
// momentum (a blend of the 12-bar and 24-bar log returns, each divided by
// its own realised volatility). Hold the three strongest names. Position
// size follows the sign of the trend: full size (just under the 25% weight
// cap) when the 12-bar return is positive, half size in a mild dip, and a
// small probe in the two least-weak names when everything is falling, so
// the bot keeps some upside if the market turns without riding a downtrend
// at full weight. A position that has lost more than 4% against its cost
// while its trend is negative is cut at the next rotation instead of being
// averaged into. Cash is a position too: in a broad sell-off most of the
// equity sits in USDC, which is how this bot tries to stay ahead of an
// equal-weight buy-and-hold baseline over a 72-bar window.
//
// The protocol is spoken directly: newline-delimited JSON on stdin
// (hello, batch..., done) and one reply line per batch on stdout. Orders
// decided on a batch fill at the next bar's open, so nothing here reacts
// to a price it could not have seen.

import { createInterface } from 'node:readline';

type SymbolInfo = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Hello = {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
};
type Batch = {
  type: 'batch';
  seq: number;
  bars: Bar[];
  fills: Array<{ status: string }>;
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
};
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const ROTATE_EVERY = 12; // bars between rotations: six decisions per 72-bar window, fees stay small
const HOLD_COUNT = 3; // names held at full conviction
const FULL_WEIGHT = 0.24; // just under the 25% cap
const HALF_WEIGHT = 0.12;
const PROBE_WEIGHT = 0.06;
const STOP_LOSS = -0.04; // cut a loser past this when its trend is negative
const SLIPPAGE_BPS = 80; // room for the next open to move, not a blank cheque

let hello: Hello | null = null;
const closes = new Map<string, number[]>();
const scales = new Map<string, SymbolInfo>();
let filledTrades = 0;
let rotations = 0;

function logReturn(series: number[], lookback: number): number | null {
  if (series.length <= lookback) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - lookback];
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function realisedVol(series: number[], lookback: number): number {
  const start = Math.max(1, series.length - lookback);
  let sumSq = 0;
  let count = 0;
  for (let i = start; i < series.length; i++) {
    const r = Math.log(series[i] / series[i - 1]);
    sumSq += r * r;
    count++;
  }
  if (count === 0) return 0.01;
  return Math.max(Math.sqrt(sumSq / count), 0.0005);
}

type Ranked = { symbol: string; score: number; ret12: number };

function rankUniverse(): Ranked[] {
  const ranked: Ranked[] = [];
  for (const [symbol, series] of closes) {
    const r12 = logReturn(series, 12);
    const r24 = logReturn(series, 24);
    if (r12 === null) continue;
    const z12 = r12 / (realisedVol(series, 12) * Math.sqrt(12));
    const z24 = r24 === null ? z12 : r24 / (realisedVol(series, 24) * Math.sqrt(24));
    ranked.push({ symbol, score: 0.6 * z12 + 0.4 * z24, ret12: r12 });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

function positionValueQuote(pos: Position): number {
  const info = scales.get(pos.symbol);
  const series = closes.get(pos.symbol);
  if (!info || !series || series.length === 0 || !hello) return 0;
  const price = series[series.length - 1];
  const exponent = info.qty_scale + info.price_scale - hello.capital.quote_scale;
  return (Number(pos.qty) * price) / 10 ** exponent;
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const warmup = hello.warmup_bars ?? 0;
  if (batch.seq < warmup) return [];
  const barInWindow = batch.seq - warmup;
  if (barInWindow % ROTATE_EVERY !== 0) return [];

  const equity = Number(batch.account.equity_quote_units);
  const cash = Number(batch.account.cash_quote_units);
  const minNotional = Number(hello.fees.min_notional_quote_units);
  if (equity <= 0) return [];
  rotations++;

  const ranked = rankUniverse();
  if (ranked.length === 0) return [];

  // Desired weights: full size only behind a positive trend.
  const desired = new Map<string, number>();
  ranked.slice(0, HOLD_COUNT).forEach((entry, index) => {
    if (entry.ret12 > 0) desired.set(entry.symbol, FULL_WEIGHT);
    else if (entry.ret12 > -0.01) desired.set(entry.symbol, HALF_WEIGHT);
    else if (index < 2) desired.set(entry.symbol, PROBE_WEIGHT);
  });

  const held = new Map(batch.account.positions.map((p) => [p.symbol, p]));
  const orders: Order[] = [];
  let spendable = cash;

  // Sells first: names that fell out of the top ranks, stopped-out losers,
  // and trims of positions grown well past their target weight.
  for (const pos of batch.account.positions) {
    const value = positionValueQuote(pos);
    const cost = Number(pos.cost_quote_units);
    const entry = ranked.find((r) => r.symbol === pos.symbol);
    const stopped = cost > 0 && value / cost - 1 < STOP_LOSS && (entry?.ret12 ?? -1) < 0;
    const target = (desired.get(pos.symbol) ?? 0) * equity;
    const stillNearTop = ranked.slice(0, HOLD_COUNT + 1).some((r) => r.symbol === pos.symbol);
    if (stopped || (target === 0 && !stillNearTop)) {
      orders.push({ side: 'sell', client_id: `r${batch.seq}-sell-${pos.symbol}`, symbol: pos.symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      held.delete(pos.symbol);
      spendable += value * 0.998;
    } else if (value > target * 1.6 && value - target > minNotional * 6) {
      const excessFraction = (value - target) / value;
      const sellQty = (BigInt(pos.qty) * BigInt(Math.floor(excessFraction * 10000))) / 10000n;
      if (sellQty > 0n) {
        orders.push({ side: 'sell', client_id: `r${batch.seq}-trim-${pos.symbol}`, symbol: pos.symbol, qty: sellQty.toString(), max_slippage_bps: SLIPPAGE_BPS });
        spendable += (value - target) * 0.998;
      }
    }
  }

  // Buys: top up each desired name toward its target weight, strongest
  // first, never spending cash the account does not have.
  for (const entry of ranked.slice(0, HOLD_COUNT)) {
    const weight = desired.get(entry.symbol);
    if (!weight) continue;
    const pos = held.get(entry.symbol);
    const current = pos ? positionValueQuote(pos) : 0;
    const target = weight * equity;
    const gap = target - current;
    if (gap < Math.max(minNotional * 3, target * 0.4)) continue;
    const spend = Math.min(gap, spendable * 0.98);
    if (spend < minNotional) continue;
    orders.push({
      side: 'buy',
      client_id: `r${batch.seq}-buy-${entry.symbol}`,
      symbol: entry.symbol,
      notional_quote_units: String(Math.floor(spend)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    spendable -= spend;
  }

  // Guardrail insurance: the contest wants at least eight trades. If the
  // rotations so far produced too few fills and the window is past its
  // halfway mark, swap the weakest held name for the next ranked one.
  if (filledTrades + orders.length < 8 && barInWindow >= 42 && ranked.length > HOLD_COUNT) {
    const weakestHeld = [...held.keys()].sort(
      (a, b) => (ranked.find((r) => r.symbol === a)?.score ?? 0) - (ranked.find((r) => r.symbol === b)?.score ?? 0),
    )[0];
    const challenger = ranked[HOLD_COUNT];
    if (weakestHeld && challenger && !held.has(challenger.symbol)) {
      const pos = held.get(weakestHeld);
      if (pos && !orders.some((o) => o.symbol === weakestHeld)) {
        orders.push({ side: 'sell', client_id: `r${batch.seq}-swap-out-${weakestHeld}`, symbol: weakestHeld, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        const spend = Math.min(PROBE_WEIGHT * equity, spendable * 0.9 + positionValueQuote(pos) * 0.9);
        if (spend >= minNotional) {
          orders.push({ side: 'buy', client_id: `r${batch.seq}-swap-in-${challenger.symbol}`, symbol: challenger.symbol, notional_quote_units: String(Math.floor(spend)), max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }
  }

  return orders.slice(0, hello.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Hello | Batch | { type: 'done' };
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    hello = msg;
    for (const info of msg.symbols) {
      scales.set(info.symbol, info);
      closes.set(info.symbol, []);
    }
    return;
  }
  if (msg.type === 'batch') {
    for (const bar of msg.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(bar.c));
      if (series.length > 96) series.shift();
      closes.set(bar.symbol, series);
    }
    filledTrades += msg.fills.filter((f) => f.status === 'filled').length;
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
});
