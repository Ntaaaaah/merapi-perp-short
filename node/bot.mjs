// merapi-perp-short — predicted-perps-week-01
// Short-biased BTC/ETH/SOL perp bot. Node 22+ stdlib only.
// Prices/funding: Hyperliquid public API. Orders: predicted.gg API.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

const API = process.env.PREDICTED_API || 'https://api.predicted.gg';
const HL = 'https://api.hyperliquid.xyz/info';
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || 'devlocal').slice(0, 8);
const STATE_PATH = process.env.BOT_STATE || './bot-state.json';
const POLL_MS = Number(process.env.POLL_MS || 120_000);
const ONCE = process.env.ONCE === '1';
const RACE_END = Date.parse(process.env.RACE_END || '2027-01-02T23:48:00Z');

const SYMBOLS = [
  { sym: 'BTC-PERP.HYPERLIQUID', hl: 'BTC', base: -0.80, inc: 0.00001 },
  { sym: 'ETH-PERP.HYPERLIQUID', hl: 'ETH', base: -0.50, inc: 0.0001 },
  { sym: 'SOL-PERP.HYPERLIQUID', hl: 'SOL', base: -0.30, inc: 0.01 },
];
// Aggressive-but-measured raise (30 Dec): ~84% -> ~160% gross target,
// hard cap 168%. The live book already holds ~87% gross, i.e. about
// 52% of the new target; the raise ramps in 50 tranches four minutes
// apart (50 x 3 legs = 150 staged orders) so the extra size is built
// organically over ~3.3 hours instead of in one clip.
const GROSS_CAP = 1.68, PER_SYM_CAP = 0.92, LONG_CAP = 0.03;
const BAND = 0.003, RAMP_BAND = 0.0012, STAGE = 0.40;
const COOLDOWN_MS = 6 * 60_000, RAMP_COOLDOWN_MS = 3 * 60_000;
const RAMP_TRANCHES = 50, RAMP_STEP_MS = 4 * 60_000, RAMP_FROM = 0.52;

export function rampScale(rampStart, now) {
  if (!rampStart) return 1;
  const step = Math.min(RAMP_TRANCHES, Math.floor(Math.max(0, now - rampStart) / RAMP_STEP_MS) + 1);
  return Math.min(1, RAMP_FROM + (1 - RAMP_FROM) * step / RAMP_TRANCHES);
}
const BTC_INVALID = 49_500, BTC_REARM = 48_800;

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function signalFromCloses(closes) {
  // closes: hourly, oldest -> newest, ideally >=168
  if (closes.length < 50) return { trend: 0, mom72: 0, mom168: 0, vol: 0.02, score: 0 };
  const last = closes[closes.length - 1];
  const e48 = ema(closes.slice(-120), 48);
  const e168 = ema(closes, Math.min(168, closes.length));
  const trend = e168 > 0 ? (e48 - e168) / e168 : 0;
  const at = n => closes[Math.max(0, closes.length - 1 - n)];
  const mom72 = at(72) > 0 ? last / at(72) - 1 : 0;
  const mom168 = at(168) > 0 ? last / at(168) - 1 : 0;
  const rets = [];
  for (let i = Math.max(1, closes.length - 72); i < closes.length; i++)
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / (rets.length || 1);
  const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length || 1)) || 0.005;
  // score in [-1,1]: negative = downtrend (favours short)
  const raw = clamp(trend * 18, -1, 1) * 0.5 + clamp(mom72 * 6, -1, 1) * 0.3 + clamp(mom168 * 4, -1, 1) * 0.2;
  return { trend, mom72, mom168, vol, score: clamp(raw, -1, 1) };
}

export function targetWeight(base, sig, funding) {
  // Short bias: base is negative. Downtrend (score<0) deepens short,
  // uptrend shrinks it; long only on very strong trend, small cap.
  const volScale = clamp(0.005 / Math.max(sig.vol, 0.003), 0.5, 1.05);
  let w;
  if (sig.score > 0.55) w = LONG_CAP * clamp((sig.score - 0.55) / 0.45, 0, 1);
  else w = base * (1 - sig.score * 0.9) * volScale;
  // Extreme funding against the position shrinks it.
  // funding>0: longs pay shorts (good for short). funding<0 hurts short.
  if (w < 0 && funding < -0.0005) w *= clamp(1 + funding * 800, 0, 1);
  if (w > 0 && funding > 0.0005) w *= clamp(1 - funding * 800, 0, 1);
  return clamp(w, -PER_SYM_CAP, LONG_CAP);
}

async function hlPost(body) {
  const r = await fetch(HL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`hyperliquid ${r.status}`);
  return r.json();
}

async function api(path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', ...(opts.headers || {}) },
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* keep text */ }
  if (!r.ok) throw new Error(`predicted ${path} ${r.status} ${text.slice(0, 200)}`);
  return json;
}

let state = { seq: 0, peak: 0, cooldownUntil: 0, lastOrderAt: {}, fills: 0, invalidated: false, rampStart: 0 };
async function loadState() {
  try { state = { ...state, ...JSON.parse(await readFile(STATE_PATH, 'utf8')) }; } catch { /* fresh */ }
}
async function saveState() {
  await mkdir(dirname(STATE_PATH) || '.', { recursive: true });
  const tmp = STATE_PATH + '.tmp';
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, STATE_PATH);
}

async function resumeSeq() {
  // Resume seq from order tape so client_order_id never collides after restart.
  try {
    const data = await api('/v1/orders?limit=200');
    const orders = Array.isArray(data) ? data : (data.items || data.orders || data.data || []);
    for (const o of orders) {
      const id = String(o.client_order_id || '');
      const m = id.match(new RegExp(`^mf1\\.${COMMIT8}\\.(\\d+)$`));
      if (m) state.seq = Math.max(state.seq, Number(m[1]));
    }
  } catch (e) { console.error('resumeSeq:', e.message); }
}

function pickNum(obj, keys) {
  for (const k of keys) { const v = Number(obj?.[k]); if (Number.isFinite(v) && v !== 0) return v; }
  return 0;
}
function extractEquity(data) {
  const root = data?.account || data?.portfolio || data?.data || data || {};
  return pickNum(root, ['equity', 'total_equity', 'balance', 'cash', 'net_liquidation_value', 'account_value']) || 100_000;
}
function extractPositions(data) {
  const arr = Array.isArray(data) ? data : (data?.items || data?.positions || data?.data?.positions || data?.data || []);
  const map = {};
  if (Array.isArray(arr)) for (const p of arr) {
    const sym = p.symbol || p.instrument || p.ticker;
    if (sym) map[sym] = pickNum(p, ['qty', 'quantity', 'position', 'size', 'amount']);
  }
  return map;
}

async function fetchMarket() {
  const now = Date.now();
  const [ctxs, mids] = await Promise.all([
    hlPost({ type: 'metaAndAssetCtxs' }),
    hlPost({ type: 'allMids' }),
  ]);
  const universe = ctxs?.[0]?.universe || [];
  const assetCtxs = ctxs?.[1] || [];
  const funding = {};
  universe.forEach((u, i) => { funding[u.name] = Number(assetCtxs[i]?.funding || 0); });
  const out = {};
  for (const s of SYMBOLS) {
    const candles = await hlPost({
      type: 'candleSnapshot',
      req: { coin: s.hl, interval: '1h', startTime: now - 200 * 3600_000, endTime: now },
    });
    const closes = (Array.isArray(candles) ? candles : []).map(c => Number(c.c)).filter(Number.isFinite);
    out[s.sym] = { px: Number(mids?.[s.hl]) || closes[closes.length - 1] || 0, closes, funding: funding[s.hl] || 0 };
  }
  return out;
}

async function placeOrder(sym, side, qty) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  state.lastOrderAt[sym] = Date.now();
  await saveState(); // persist seq BEFORE sending: no id reuse on crash
  const res = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({
      client_order_id: clientOrderId, symbol: sym, asset_class: 'crypto', side, type: 'market',
      qty: String(qty), time_in_force: 'gtc',
    }),
  });
  if (Number(res?.order?.filled_qty) > 0) state.fills += 1;
  await saveState();
  console.log(`order ${clientOrderId} ${side} ${qty} ${sym}`, JSON.stringify(res).slice(0, 160));
  return res;
}

async function cycle() {
  const now = Date.now();
  const msLeft = RACE_END - now;
  let phase = 'trade';
  if (msLeft <= 0) phase = 'done';
  else if (msLeft <= 30 * 60_000) phase = 'flatten';
  else if (msLeft <= 2 * 3600_000) phase = 'no-increase';

  const [market, account] = await Promise.all([
    fetchMarket(),
    api('/v1/account').catch(() => api('/v1/portfolio')),
  ]);
  let positions = extractPositions(account);
  if (!Object.keys(positions).length) {
    try { positions = extractPositions(await api('/v1/positions')); } catch { /* flat */ }
  }
  const equity = extractEquity(account);
  if (equity > state.peak) state.peak = equity;
  const dd = state.peak > 0 ? 1 - equity / state.peak : 0;

  // BTC invalidation: 2 hourly closes above level, or spot sustained above.
  const btc = market['BTC-PERP.HYPERLIQUID'];
  const last2 = btc.closes.slice(-2);
  if (!state.invalidated && last2.length === 2 && last2.every(c => c > BTC_INVALID)) state.invalidated = true;
  if (state.invalidated && btc.px < BTC_REARM) state.invalidated = false;

  let sizeScale = rampScale(state.rampStart, now);
  if (dd > 0.045 && now >= state.cooldownUntil) {
    state.cooldownUntil = now + 24 * 3600_000;
    state.peak = equity; // reset after cooldown so we don't stay flat forever
  }
  if (now < state.cooldownUntil) sizeScale = 0;
  else if (dd > 0.025) sizeScale *= 0.5;

  const targets = {};
  let gross = 0;
  for (const s of SYMBOLS) {
    const m = market[s.sym];
    const sig = signalFromCloses(m.closes);
    let w = targetWeight(s.base, sig, m.funding) * sizeScale;
    if (state.invalidated && w < 0) w = 0;
    if (phase === 'flatten' || phase === 'done') w = 0;
    targets[s.sym] = { w, sig, px: m.px, funding: m.funding };
    gross += Math.abs(w);
  }
  if (gross > GROSS_CAP) for (const s of SYMBOLS) targets[s.sym].w *= GROSS_CAP / gross;

  const curGross = SYMBOLS.reduce((a, s) => a + Math.abs((positions[s.sym] || 0) * market[s.sym].px), 0) / equity;
  console.log(
    `[${new Date(now).toISOString()}] equity=${equity.toFixed(2)} dd=${(dd * 100).toFixed(2)}% ` +
    `gross=${(curGross * 100).toFixed(2)}% scale=${sizeScale.toFixed(2)} fills=${state.fills} seq=${state.seq} phase=${phase}` +
    (state.invalidated ? ' INVALIDATED' : '') + (sizeScale === 0 ? ' COOLDOWN' : ''));
  for (const s of SYMBOLS) {
    const cur = equity > 0 ? (positions[s.sym] || 0) * market[s.sym].px / equity : 0;
    console.log(`  ${s.sym} px=${market[s.sym].px} cur=${(cur * 100).toFixed(2)}% tgt=${(targets[s.sym].w * 100).toFixed(2)}% score=${targets[s.sym].sig.score.toFixed(3)} funding=${market[s.sym].funding}`);
  }
  if (phase === 'done') { await saveState(); return; }

  for (const s of SYMBOLS) {
    const px = market[s.sym].px;
    if (!px || equity <= 0) continue;
    const curQty = positions[s.sym] || 0;
    const tgtQty = targets[s.sym].w * equity / px;
    let deltaQty = (tgtQty - curQty) * STAGE;
    const deltaUsd = Math.abs(deltaQty * px);
    const ramping = sizeScale > 0 && sizeScale < 1;
    if (deltaUsd < (ramping ? RAMP_BAND : BAND) * equity && phase !== 'flatten') continue;
    if (phase === 'no-increase' && Math.abs(tgtQty) > Math.abs(curQty)) continue;
    if (now - (state.lastOrderAt[s.sym] || 0) < (ramping ? RAMP_COOLDOWN_MS : COOLDOWN_MS) && phase !== 'flatten') continue;
    // Cap single order at 20% equity (venue refuses opens above 25%).
    const maxQty = 0.20 * equity / px;
    deltaQty = clamp(deltaQty, -maxQty, maxQty);
    const qty = Math.floor(Math.abs(deltaQty) / s.inc) * s.inc;
    if (qty < s.inc) continue;
    const side = deltaQty > 0 ? 'buy' : 'sell';
    try { await placeOrder(s.sym, side, Number(qty.toFixed(8))); }
    catch (e) { console.error(`order failed ${s.sym}:`, e.message); }
  }
  await saveState();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!KEY) { console.error('CT_API_KEY kosong — berhenti, tidak ada order.'); process.exit(1); }
  await loadState();
  await resumeSeq();
  do { try { await cycle(); } catch (e) { console.error(e); } if (!ONCE) await sleep(POLL_MS); } while (!ONCE);
}
