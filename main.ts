// BTC Ledger bot (agent-fun/btc-ledger/v1).
//
// Reads one BTC-quoted 15-minute candle per line on stdin and answers each
// with one decision line (hold / buy pct / sell pct) before the next line.
//
// Strategy: per-asset EMA trend following with a dead zone and a stop-loss.
//   - fast EMA (span FAST, default 4) vs slow EMA (span SLOW, default 16) on
//     closes; trend = (fast - slow) / slow.
//   - Buy BUY_PCT% of total holdings when trend > +THRESH and not holding.
//   - Sell 100% when trend < -THRESH and holding.
//   - Stop-loss: sell 100% when close falls STOP below the position's entry.
//   - The bot simulates its own fills exactly like the replay (fills at the
//     next candle's open, 0.3% fee, min trade 20% of holdings), so it never
//     sends an order it knows will be rejected for insufficient BTC.
//   - Fully deterministic: same input lines always give the same answers
//     (no randomness, no time, no network).
//
// Parameters come from the environment (defaults are the tuned values):
//   FAST, SLOW (EMA spans), THRESH (dead zone, e.g. 0.001), BUY_PCT (20-100),
//   STOP (stop-loss fraction, e.g. 0.03; 0 disables).

const STEP_MS = 900000;
const PBTC = 1000000000000n;
const QTY_PER_UNIT = 1000000000000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

function envInt(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined) return def;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}
function envFloat(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined) return def;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : def;
}

const FAST = Math.max(1, envInt("FAST", 6));
const SLOW = Math.max(FAST + 1, envInt("SLOW", 10));
const THRESH = envFloat("THRESH", 0.002);
const BUY_PCT = Math.min(100, Math.max(20, envInt("BUY_PCT", 30)));
const STOP = envFloat("STOP", 0.03);

const HOLD_LINE = '{"action":"hold"}\n';
const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

type Pending = { side: "buy"; spend: bigint; t: number } | { side: "sell"; qty: bigint; t: number } | null;

interface AssetState {
  closes: bigint[]; // close prices, pBTC per whole unit
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // position, in 1e-12 units
  entry: bigint; // volume-weighted entry price (open at fill), pBTC
  pending: Pending;
  latestClose: bigint;
  hasClose: boolean;
}

const assets = new Map<string, AssetState>();
let btc = PBTC; // BTC balance, pBTC

function stateOf(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], emaFast: null, emaSlow: null, qty: 0n, entry: 0n, pending: null, latestClose: 0n, hasClose: false };
    assets.set(asset, s);
  }
  return s;
}

function totalHoldings(): bigint {
  let e = btc;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.hasClose) e += value(s.qty, s.latestClose);
  }
  return e;
}

function reservedBuys(except?: AssetState): bigint {
  let r = 0n;
  for (const s of assets.values()) {
    if (s !== except && s.pending !== null && s.pending.side === "buy") r += s.pending.spend;
  }
  return r;
}

function decide(line: string): string {
  let c: unknown;
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD_LINE;
  }
  if (c === null || typeof c !== "object" || Array.isArray(c)) return HOLD_LINE;
  const o = c as Record<string, unknown>;
  const asset = o["asset"];
  const t = o["t"];
  const openS = o["open"];
  const closeS = o["close"];
  if (
    typeof asset !== "string" ||
    typeof t !== "number" ||
    !Number.isInteger(t) ||
    typeof openS !== "string" ||
    typeof closeS !== "string" ||
    !/^\d{1,20}$/.test(openS) ||
    !/^\d{1,20}$/.test(closeS)
  ) {
    return HOLD_LINE;
  }
  const open = BigInt(openS);
  const close = BigInt(closeS);
  if (open <= 0n || close <= 0n) return HOLD_LINE;
  const s = stateOf(asset);

  // 1. Settle the pending order decided on this asset's previous line: it
  // filled at this candle's open only when this is the very next step.
  const pending = s.pending;
  s.pending = null;
  if (pending !== null) {
    if (t === pending.t + STEP_MS) {
      if (pending.side === "buy") {
        const qty = (afterFee(pending.spend) * QTY_PER_UNIT) / open;
        if (qty > 0n) {
          btc -= pending.spend;
          if (s.qty > 0n) {
            s.entry = (s.entry * s.qty + open * qty) / (s.qty + qty);
          } else {
            s.entry = open;
          }
          s.qty += qty;
        }
      } else {
        const qty = pending.qty <= s.qty ? pending.qty : s.qty;
        if (qty > 0n) {
          btc += afterFee(value(qty, open));
          s.qty -= qty;
          if (s.qty === 0n) s.entry = 0n;
        }
      }
    }
    // Otherwise the order was rejected (no candle at the next step): nothing changes.
  }

  // 2. Update price history and EMAs (floats; deterministic in this engine).
  s.latestClose = close;
  s.hasClose = true;
  s.closes.push(close);
  const closeNum = Number(close);
  const aFast = 2 / (FAST + 1);
  const aSlow = 2 / (SLOW + 1);
  s.emaFast = s.emaFast === null ? closeNum : closeNum * aFast + s.emaFast * (1 - aFast);
  s.emaSlow = s.emaSlow === null ? closeNum : closeNum * aSlow + s.emaSlow * (1 - aSlow);

  // Need enough history for the slow EMA to mean something.
  if (s.closes.length < SLOW) return HOLD_LINE;
  const fast = s.emaFast as number;
  const slow = s.emaSlow as number;
  if (!(slow > 0)) return HOLD_LINE;
  const trend = (fast - slow) / slow;

  const e = totalHoldings();

  // 3a. Stop-loss: exit a losing position before the drawdown deepens.
  if (s.qty > 0n && STOP > 0 && s.entry > 0n) {
    // close < entry * (1 - STOP), in integers: close * 1e6 < entry * (1e6 - STOP*1e6)
    const stopScaled = Math.round(STOP * 1000000);
    if (close * 1000000n < s.entry * BigInt(1000000 - stopScaled)) {
      const qty = s.qty;
      s.pending = { side: "sell", qty, t };
      return `{"action":"sell","pct":100}\n`;
    }
  }

  // 3b. Trend exit.
  if (s.qty > 0n && trend < -THRESH) {
    const qty = s.qty;
    s.pending = { side: "sell", qty, t };
    return `{"action":"sell","pct":100}\n`;
  }

  // 3c. Trend entry.
  if (s.qty === 0n && trend > THRESH) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= btc - reservedBuys(s)) {
      s.pending = { side: "buy", spend, t };
      return `{"action":"buy","pct":${BUY_PCT}}\n`;
    }
  }

  return HOLD_LINE;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

for await (const line of stdinLines()) {
  const out = decide(line);
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}
