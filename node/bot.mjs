// Live crypto perpetuals trading bot for predicted-perps-week-01 (Node 22+, stdlib only).
// Strategy: Dollar-neutral Funding-Carry + Volatility-Targeted Cross-Sectional Momentum
// engineered for annualized MPPM(gamma = 10) over UTC daily splits (365 periods/year).
//
// Zero third-party dependencies. Never commit API keys or secrets.
// Data source: Hyperliquid public POST https://api.hyperliquid.xyz/info { type: "metaAndAssetCtxs" }.
// Venue API: predicted.gg OpenAPI (GET /v1/account, GET /v1/positions, GET /v1/instruments, POST /v1/orders).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const PERP_SYMBOL_RE = /^[A-Z0-9]+-PERP\.HYPERLIQUID$/;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';

const DEFAULT_SYMBOLS = [
  'BTC-PERP.HYPERLIQUID',
  'ETH-PERP.HYPERLIQUID',
  'SOL-PERP.HYPERLIQUID',
  'HYPE-PERP.HYPERLIQUID',
  'SUI-PERP.HYPERLIQUID',
  'AVAX-PERP.HYPERLIQUID',
  'LINK-PERP.HYPERLIQUID',
  'DOGE-PERP.HYPERLIQUID',
];

// Strategy & risk constants tuned for MPPM(gamma = 10) with passive maker execution
const WEIGHT_CARRY = 0.50;
const WEIGHT_MOMENTUM = 0.50;
const HARD_MAX_GROSS_LEVERAGE = 0.80;
const HARD_MAX_ORDER_FRAC = 0.18; // Strictly below predicted.gg's 25% per-order limit
const DAILY_DRAWDOWN_LIMIT = 0.015; // -1.5% from UTC-day open equity -> flatten until next UTC day
const PEAK_DRAWDOWN_LIMIT = 0.030; // -3.0% from peak equity -> flatten until next UTC day
const TARGET_LEGS_PER_SIDE = 2; // Top-2 longs + bottom-2 shorts for balanced diversification
const RAMP_TRANCHES = 3; // 4 legs * 3 tranches = 12 fills cleanly above window_fills >= 10
const MIN_FILLS_TARGET = 12;
const RAMP_COOLDOWN_MS = 20 * 60 * 1000; // 20 min between ramp tranches
const STEADY_COOLDOWN_MS = 4 * 60 * 60 * 1000; // 4 hours between routine rebalances
const STALE_ORDER_MS = 240_000; // Cancel unfilled resting limit orders after 4 minutes
const REBALANCE_MIN_FRAC = 0.15; // Ignore rebalances < 15% of equity (anti-churn fee control)
const RAMP_MIN_FRAC = 0.015; // Smaller floor during day-1 ramp so 3rd tranche never stalls
const REBALANCE_MIN_USD = 25;
const SWAP_SCORE_MARGIN = 0.70; // Rank hysteresis z-score margin before replacing an incumbent leg
const MAX_ORDERS_PER_UTC_DAY = 6; // Daily cap once MIN_FILLS_TARGET is reached
const TRAIL_ARM_PCT = 0.018; // Arm leg-level trailing profit lock at +1.8% unrealized return
const TRAIL_LOCK_GIVEBACK = 0.008; // Lock gains on 0.8% giveback from peak unrealized return
const MAKER_FALLBACK_OFFSET = 0.0002; // 2 bps passive offset from markPx when BBO unavailable
const MAX_HISTORY_POINTS = 180; // ~3 hours fallback at 60s polling
const CANDLE_LOOKBACK_HOURS = 48;
const CANDLES_REFRESH_MS = 10 * 60 * 1000;
const INSTRUMENTS_REFRESH_MS = 30 * 60 * 1000;
const FILLS_RECONCILE_MS = 5 * 60 * 1000;
const TARGET_DAILY_VOL_SCALE = 0.03; // Dial gross down if avg cross-sectional daily vol spikes > 3%

const DEFAULT_SZ_DECIMALS = {
  BTC: 5,
  ETH: 4,
  SOL: 2,
  HYPE: 2,
  SUI: 1,
  AVAX: 2,
  LINK: 1,
  DOGE: 0,
};

const DEFAULT_PRICE_INCREMENTS = {
  BTC: '1',
  ETH: '0.1',
  SOL: '0.01',
  HYPE: '0.001',
  SUI: '0.0001',
  AVAX: '0.001',
  LINK: '0.001',
  DOGE: '0.00001',
};

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function utcDayKey(tsMs = Date.now()) {
  return new Date(tsMs).toISOString().slice(0, 10);
}

function coinFromSymbol(symbol) {
  const m = symbol.match(/^([A-Z0-9]+)-PERP\.HYPERLIQUID$/);
  return m ? m[1] : null;
}

/** Hard perp-only compliance guard: blocks any spot symbol or wrong asset_class. */
export function assertPerpOrder(order) {
  if (!order || typeof order !== 'object') {
    throw new Error('Order payload must be an object');
  }
  if (order.asset_class !== ASSET_CLASS) {
    throw new Error(`Blocked non-crypto order asset_class=${String(order.asset_class)}`);
  }
  if (!PERP_SYMBOL_RE.test(String(order.symbol ?? ''))) {
    throw new Error(`Blocked out-of-class symbol=${String(order.symbol)} (only <BASE>-PERP.HYPERLIQUID allowed)`);
  }
  if (!/^mf1\.[0-9a-f]{8}\.[0-9]+$/.test(String(order.client_order_id ?? ''))) {
    throw new Error(`Blocked untagged/invalid client_order_id=${String(order.client_order_id)}`);
  }
  if (order.side !== 'buy' && order.side !== 'sell') {
    throw new Error(`Invalid order side=${String(order.side)}`);
  }
  if (order.time_in_force !== TIME_IN_FORCE) {
    throw new Error(`Invalid time_in_force=${String(order.time_in_force)}`);
  }
  const hasQty = order.qty !== undefined;
  const hasNotional = order.notional !== undefined;
  if (hasQty === hasNotional) {
    throw new Error('Order must set exactly one of qty or notional');
  }
  if (order.type !== 'limit' && order.type !== 'market') {
    throw new Error(`Invalid order type=${String(order.type)}`);
  }
  if (order.type === 'limit') {
    const lp = String(order.limit_price ?? '');
    if (!/^\d+(\.\d+)?$/.test(lp) || !(Number(lp) > 0)) {
      throw new Error(`Limit order missing valid positive decimal limit_price=${lp}`);
    }
  }
}

/** Count significant figures in a positive plain decimal string (no scientific notation). */
export function countSigFigs(decStr) {
  const s = String(decStr ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return Infinity;
  if (!s.includes('.')) {
    const stripped = s.replace(/^0+/, '').replace(/0+$/, '');
    return stripped.length || 1;
  }
  const [intPart, fracPart] = s.split('.');
  const cleanInt = intPart.replace(/^0+/, '');
  if (cleanInt.length > 0) {
    return cleanInt.length + fracPart.length;
  }
  const cleanFrac = fracPart.replace(/^0+/, '');
  return cleanFrac.length || 1;
}

/** True iff plain decimal string is a whole number OR has <= 5 significant figures (Hyperliquid rule). */
export function isHyperliquidPriceValid(decStr) {
  const s = String(decStr ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s) || !(Number(s) > 0)) return false;
  if (!s.includes('.')) return true;
  return countSigFigs(s) <= 5;
}

function formatPlainDecimal(value, maxDecimals) {
  const d = Math.max(0, Math.min(10, maxDecimals));
  const fixed = value.toFixed(d);
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '');
}

/**
 * Format a passive maker limit price obeying BOTH:
 *  1. Exact multiple of instrument price_increment (tick size)
 *  2. Hyperliquid rule: <= 5 significant figures OR whole number
 * Passive rounding: 'buy' floors down, 'sell' ceils up.
 */
export function formatHyperliquidLimitPrice(price, priceIncrement, side = 'buy') {
  const px = Number(price);
  if (!Number.isFinite(px) || px <= 0) {
    throw new Error(`Invalid limit price input: ${price}`);
  }
  const isBuy = side !== 'sell';
  const tickNum = Number(priceIncrement);
  const hasTick = Number.isFinite(tickNum) && tickNum > 0;
  const tickDec = hasTick ? countIncrementDecimals(String(priceIncrement)) : 8;

  // Determine the decimal precision that yields <= 5 sig figs (0 decimals for whole numbers >= 10000).
  const mag = Math.floor(Math.log10(px));
  const sigDec = px >= 10000 ? 0 : Math.max(0, 4 - mag);
  const maxDec = hasTick ? Math.min(sigDec, tickDec) : sigDec;

  const snapToTick = (rawVal, roundDown) => {
    if (!hasTick) {
      const scale = 10 ** maxDec;
      const units = roundDown ? Math.floor(rawVal * scale + 1e-12) : Math.ceil(rawVal * scale - 1e-12);
      return units / scale;
    }
    // Use integer arithmetic scaled by tickDec to avoid floating-point drift on non-power-of-10 ticks (e.g. 0.05, 0.25).
    const scale = 10 ** tickDec;
    const tickInt = Math.max(1, Math.round(tickNum * scale));
    const rawInt = roundDown ? Math.floor(rawVal * scale + 1e-9) : Math.ceil(rawVal * scale - 1e-9);
    const k = roundDown ? Math.floor(rawInt / tickInt) : Math.ceil(rawInt / tickInt);
    return (k * tickInt) / scale;
  };

  // Start by rounding with the coarser of tick and 5-sig-fig step, then enforce both constraints strictly.
  const sigStep = 10 ** -sigDec;
  const effStep = hasTick ? Math.max(tickNum, sigStep) : sigStep;
  let candidate = isBuy
    ? Math.floor(px / effStep + 1e-12) * effStep
    : Math.ceil(px / effStep - 1e-12) * effStep;

  candidate = snapToTick(candidate, isBuy);

  // Guard against edge cases where a non-power-of-10 tick produces 6 sig figs (e.g. 1234.75 on tick 0.25).
  const stepDir = isBuy ? -1 : 1;
  const searchStep = hasTick ? tickNum : sigStep;
  for (let i = 0; i < 16; i++) {
    if (candidate <= 0) {
      candidate = hasTick ? tickNum : 10 ** -maxDec;
      break;
    }
    const formatted = formatPlainDecimal(candidate, tickDec);
    if (isHyperliquidPriceValid(formatted)) {
      return formatted;
    }
    if (i < 8) {
      candidate = snapToTick(candidate + stepDir * searchStep, isBuy);
    } else {
      const coarseStep = Math.max(sigStep, 1);
      const nextGrid = isBuy
        ? Math.floor(candidate / coarseStep) * coarseStep
        : Math.ceil(candidate / coarseStep) * coarseStep;
      candidate = Math.max(hasTick ? tickNum : 10 ** -maxDec, snapToTick(nextGrid, isBuy));
    }
  }

  // Guaranteed whole-number fallback for large prices or tick-aligned fallback.
  const whole = isBuy ? Math.max(1, Math.floor(px)) : Math.max(1, Math.ceil(px));
  const alignedWhole = hasTick && tickNum >= 1 ? snapToTick(whole, isBuy) : whole;
  return formatPlainDecimal(alignedWhole, hasTick && tickNum >= 1 ? 0 : tickDec);
}

function countIncrementDecimals(incStr) {
  const s = String(incStr ?? '').trim();
  const dot = s.indexOf('.');
  if (dot < 0) return 0;
  return s.slice(dot + 1).replace(/0+$/, '').length;
}

function floorToDecimals(value, decimals) {
  const d = Math.max(0, Math.min(8, decimals));
  const scale = 10 ** d;
  const floored = Math.floor(Math.max(0, value) * scale + 1e-12) / scale;
  return d === 0 ? String(Math.floor(floored)) : floored.toFixed(d);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function zScoreMap(rawMap) {
  const entries = [...rawMap.entries()].filter(([, v]) => Number.isFinite(v));
  if (entries.length < 2) return new Map(entries.map(([k]) => [k, 0]));
  const mean = entries.reduce((acc, [, v]) => acc + v, 0) / entries.length;
  const variance = entries.reduce((acc, [, v]) => acc + (v - mean) ** 2, 0) / entries.length;
  const sd = Math.sqrt(variance);
  if (!(sd > 1e-12)) return new Map(entries.map(([k]) => [k, 0]));
  return new Map(entries.map(([k, v]) => [k, clamp((v - mean) / sd, -2.5, 2.5)]));
}

async function fetchJsonWithRetry(url, init = {}, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
        const retryAfterSec = Number(res.headers.get('retry-after') ?? '0');
        const waitMs = retryAfterSec > 0 ? Math.min(retryAfterSec * 1000, 15_000) : 500 * 2 ** (attempt - 1);
        lastErr = new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 240)}`);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        throw lastErr;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 400)}`);
      }
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      const isHttpClientErr = /^HTTP 4\d\d /.test(String(err?.message ?? ''));
      if (isHttpClientErr || attempt >= maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
    }
  }
  throw lastErr;
}

async function apiJson(baseUrl, apiKey, path, init = {}, maxAttempts = 3) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  return fetchJsonWithRetry(
    url,
    {
      ...init,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    },
    maxAttempts,
  );
}

/** Fetch live markPx, midPx, funding (hourly), premium, prevDayPx, OI, dayNtlVlm from Hyperliquid. */
export async function fetchHyperliquidMarket(symbols) {
  const doc = await fetchJsonWithRetry(HYPERLIQUID_INFO_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
  });
  if (!Array.isArray(doc) || doc.length < 2 || !Array.isArray(doc[0]?.universe) || !Array.isArray(doc[1])) {
    throw new Error('Unexpected Hyperliquid metaAndAssetCtxs payload');
  }
  const [meta, ctxs] = doc;
  const byCoin = new Map();
  for (let i = 0; i < meta.universe.length; i++) {
    const u = meta.universe[i];
    const c = ctxs[i];
    if (!u?.name || !c) continue;
    byCoin.set(u.name.toUpperCase(), { meta: u, ctx: c });
  }

  const out = new Map();
  for (const symbol of symbols) {
    const coin = coinFromSymbol(symbol);
    if (!coin) continue;
    const entry = byCoin.get(coin);
    if (!entry) continue;
    const markPx = Number(entry.ctx.markPx ?? entry.ctx.midPx ?? 0);
    const oraclePx = Number(entry.ctx.oraclePx ?? markPx);
    const prevDayPx = Number(entry.ctx.prevDayPx ?? markPx);
    const funding = Number(entry.ctx.funding ?? 0);
    const premium = Number(entry.ctx.premium ?? (oraclePx > 0 ? (markPx - oraclePx) / oraclePx : 0));
    const openInterest = Number(entry.ctx.openInterest ?? 0);
    const dayNtlVlm = Number(entry.ctx.dayNtlVlm ?? 0);
    const impactBid = Array.isArray(entry.ctx.impactPxs) ? Number(entry.ctx.impactPxs[0] ?? 0) : 0;
    const impactAsk = Array.isArray(entry.ctx.impactPxs) ? Number(entry.ctx.impactPxs[1] ?? 0) : 0;
    const szDecimals = Number.isInteger(entry.meta.szDecimals)
      ? entry.meta.szDecimals
      : (DEFAULT_SZ_DECIMALS[coin] ?? 2);
    if (!Number.isFinite(markPx) || markPx <= 0) continue;
    out.set(symbol, {
      symbol,
      coin,
      markPx,
      bestBid: Number.isFinite(impactBid) && impactBid > 0 ? impactBid : null,
      bestAsk: Number.isFinite(impactAsk) && impactAsk > 0 ? impactAsk : null,
      oraclePx: Number.isFinite(oraclePx) && oraclePx > 0 ? oraclePx : markPx,
      prevDayPx: Number.isFinite(prevDayPx) && prevDayPx > 0 ? prevDayPx : markPx,
      funding: Number.isFinite(funding) ? funding : 0,
      premium: Number.isFinite(premium) ? premium : 0,
      openInterestUsd: Number.isFinite(openInterest) ? openInterest * markPx : 0,
      dayNtlVlm: Number.isFinite(dayNtlVlm) ? dayNtlVlm : 0,
      szDecimals,
      priceIncrement: DEFAULT_PRICE_INCREMENTS[coin] ?? null,
      minQty: 10 ** -szDecimals,
      tradable: true,
      shortable: true,
      multiplier: 1,
    });
  }
  return out;
}

/** Fetch live top-of-book BBO from Hyperliquid l2Book for exact passive maker pricing. */
export async function fetchHyperliquidBbo(symbols) {
  const bbo = new Map();
  await Promise.all(
    symbols.map(async (symbol) => {
      const coin = coinFromSymbol(symbol);
      if (!coin) return;
      try {
        const doc = await fetchJsonWithRetry(
          HYPERLIQUID_INFO_URL,
          {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'l2Book', coin }),
          },
          2,
        );
        const bidPx = Number(doc?.levels?.[0]?.[0]?.px ?? 0);
        const askPx = Number(doc?.levels?.[1]?.[0]?.px ?? 0);
        if (Number.isFinite(bidPx) && bidPx > 0 && Number.isFinite(askPx) && askPx > 0) {
          bbo.set(symbol, { bestBid: bidPx, bestAsk: askPx });
        }
      } catch {
        // Graceful fallback to impactPxs / markPx offset handled by caller.
      }
    }),
  );
  return bbo;
}

/** Fetch last 48h of 1h candles from Hyperliquid candleSnapshot (cached per coin). */
export async function fetchHyperliquidCandles(symbols, candleCache = new Map(), nowMs = Date.now()) {
  const out = new Map();
  const startTime = nowMs - CANDLE_LOOKBACK_HOURS * 3600 * 1000;
  await Promise.all(
    symbols.map(async (symbol) => {
      const coin = coinFromSymbol(symbol);
      if (!coin) return;
      const cached = candleCache.get(coin);
      if (cached && nowMs - cached.fetchedAt < CANDLES_REFRESH_MS && Array.isArray(cached.candles) && cached.candles.length >= 6) {
        out.set(symbol, cached.candles);
        return;
      }
      try {
        const doc = await fetchJsonWithRetry(
          HYPERLIQUID_INFO_URL,
          {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'candleSnapshot',
              req: { coin, interval: '1h', startTime, endTime: nowMs },
            }),
          },
          2,
        );
        if (Array.isArray(doc) && doc.length >= 2) {
          const candles = doc
            .map((c) => ({ t: Number(c.t), c: Number(c.c), h: Number(c.h), l: Number(c.l), o: Number(c.o) }))
            .filter((c) => Number.isFinite(c.t) && Number.isFinite(c.c) && c.c > 0)
            .sort((a, b) => a.t - b.t);
          if (candles.length >= 2) {
            candleCache.set(coin, { fetchedAt: nowMs, candles });
            out.set(symbol, candles);
          }
        }
      } catch {
        if (cached?.candles?.length) {
          out.set(symbol, cached.candles);
        }
      }
    }),
  );
  return out;
}

/** Load instrument specs from predicted.gg (paginated) to obey exact tradable list, qty_increment, & price_increment. */
async function refreshVenueInstruments(state) {
  const specs = new Map();
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({
      asset_class: ASSET_CLASS,
      instrument_type: 'perp',
      limit: '200',
    });
    if (cursor) qs.set('cursor', cursor);
    const res = await apiJson(state.baseUrl, state.apiKey, `/v1/instruments?${qs.toString()}`);
    for (const item of res.items ?? []) {
      const sym = String(item.symbol ?? '');
      if (!PERP_SYMBOL_RE.test(sym)) continue;
      specs.set(sym, {
        symbol: sym,
        tradable: item.tradable === true && item.close_only !== true && item.status === 'active',
        closeOnly: item.close_only === true,
        shortable: item.shortable !== false,
        minQty: Number(item.min_qty ?? 0) || 0,
        qtyDecimals: item.qty_increment ? countIncrementDecimals(item.qty_increment) : null,
        priceIncrement: item.price_increment ? String(item.price_increment) : null,
        priceDecimals: item.price_increment ? countIncrementDecimals(item.price_increment) : null,
        multiplier: Number(item.multiplier ?? 1) || 1,
      });
    }
    if (!res.has_more || !res.next_cursor) break;
    cursor = String(res.next_cursor);
  }
  state.venueSpecs = specs;
  state.venueSpecsAt = Date.now();
  const unsupported = state.symbols.filter((sym) => {
    const spec = specs.get(sym);
    return !spec || !spec.tradable;
  });
  const supported = state.symbols.filter((sym) => specs.get(sym)?.tradable === true);
  if (unsupported.length > 0) {
    console.log(
      `[${new Date().toISOString()}] venue tradable filter: active=${supported.join(',') || 'none'} skipped=${unsupported.join(',')}`,
    );
  }
}

/** Return candidate symbols strictly intersected with tradable === true venue instruments when loaded. */
export function filterTradableSymbols(candidateSymbols, venueSpecs) {
  if (!venueSpecs || venueSpecs.size === 0) return candidateSymbols;
  return candidateSymbols.filter((sym) => venueSpecs.get(sym)?.tradable === true);
}

function loadPersistentState(stateFile) {
  const nowSec = Math.floor(Date.now() / 1000);
  const empty = {
    seq: nowSec,
    utcDay: utcDayKey(),
    dayOpenEquity: null,
    peakEquity: null,
    haltedDay: null,
    haltReason: null,
    estimatedFills: 0,
    dailyOrderCount: 0,
    lastOrderAt: {},
    openOrderSentAt: {},
    legPeakPnlPct: {},
    trailExitCooldownUntil: {},
    history: {},
  };
  if (!stateFile || !existsSync(stateFile)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return {
      ...empty,
      ...parsed,
      seq: Math.max(nowSec, Number(parsed?.seq ?? 0) || 0),
      estimatedFills: Number(parsed?.estimatedFills ?? 0) || 0,
      dailyOrderCount: Number(parsed?.dailyOrderCount ?? 0) || 0,
      lastOrderAt: parsed?.lastOrderAt && typeof parsed.lastOrderAt === 'object' ? parsed.lastOrderAt : {},
      openOrderSentAt: parsed?.openOrderSentAt && typeof parsed.openOrderSentAt === 'object' ? parsed.openOrderSentAt : {},
      legPeakPnlPct: parsed?.legPeakPnlPct && typeof parsed.legPeakPnlPct === 'object' ? parsed.legPeakPnlPct : {},
      trailExitCooldownUntil: parsed?.trailExitCooldownUntil && typeof parsed.trailExitCooldownUntil === 'object' ? parsed.trailExitCooldownUntil : {},
      history: parsed?.history && typeof parsed.history === 'object' ? parsed.history : {},
    };
  } catch (err) {
    console.warn(`[state] failed to parse ${stateFile}, starting fresh: ${err.message}`);
    return empty;
  }
}

function savePersistentState(stateFile, pstate) {
  if (!stateFile) return;
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(pstate)}\n`, 'utf8');
    renameSync(tmp, stateFile);
  } catch (err) {
    console.warn(`[state] failed to persist ${stateFile}: ${err.message}`);
  }
}

function updatePriceHistory(pstate, market, nowMs, pollSec) {
  const maxGapMs = Math.max(10 * 60 * 1000, 5 * pollSec * 1000);
  for (const [symbol, m] of market.entries()) {
    const prev = Array.isArray(pstate.history[symbol]) ? pstate.history[symbol] : [];
    const filtered = prev.length > 0 && nowMs - prev[prev.length - 1].t > maxGapMs ? [] : prev;
    filtered.push({ t: nowMs, px: m.markPx });
    if (filtered.length > MAX_HISTORY_POINTS) {
      filtered.splice(0, filtered.length - MAX_HISTORY_POINTS);
    }
    pstate.history[symbol] = filtered;
  }
}

function logReturnLookback(series, lookbackMs, fallbackPx, currentPx) {
  if (!Array.isArray(series) || series.length < 2) {
    return fallbackPx > 0 ? Math.log(currentPx / fallbackPx) : 0;
  }
  const nowT = series[series.length - 1].t;
  const targetT = nowT - lookbackMs;
  let anchor = series[0];
  for (let i = series.length - 1; i >= 0; i--) {
    if (series[i].t <= targetT) {
      anchor = series[i];
      break;
    }
  }
  if (!anchor || anchor.px <= 0 || nowT - anchor.t < lookbackMs * 0.25) {
    return fallbackPx > 0 ? Math.log(currentPx / fallbackPx) : 0;
  }
  return Math.log(currentPx / anchor.px);
}

function realizedVolatility(series, fallbackRet) {
  if (Array.isArray(series) && series.length >= 6) {
    const rets = [];
    for (let i = 1; i < series.length; i++) {
      const p0 = series[i - 1].px;
      const p1 = series[i].px;
      const dtMin = Math.max(0.25, (series[i].t - series[i - 1].t) / 60_000);
      if (p0 > 0 && p1 > 0) {
        rets.push(Math.log(p1 / p0) / Math.sqrt(dtMin));
      }
    }
    if (rets.length >= 5) {
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const v = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
      // Scale 1-min vol to daily vol (sqrt(1440)) with conservative floor.
      const dailyVol = Math.sqrt(v) * Math.sqrt(1440);
      if (Number.isFinite(dailyVol) && dailyVol > 0) {
        return clamp(dailyVol, 0.012, 0.20);
      }
    }
  }
  return clamp(Math.max(0.02, Math.abs(fallbackRet) * 0.85), 0.015, 0.15);
}

/** Compute 4h and 24h log returns + hourly-scaled daily vol from 1h candles (graceful null fallback). */
function candleMetrics(candles, currentPx) {
  if (!Array.isArray(candles) || candles.length < 5) return null;
  const latest = candles[candles.length - 1];
  const latestT = latest.t;
  const findCloseAtOrBefore = (targetT) => {
    let best = null;
    for (let i = candles.length - 1; i >= 0; i--) {
      if (candles[i].t <= targetT) {
        best = candles[i];
        break;
      }
    }
    return best;
  };
  const c4 = findCloseAtOrBefore(latestT - 4 * 3600 * 1000);
  const c24 = findCloseAtOrBefore(latestT - 24 * 3600 * 1000) ?? candles[0];
  const pxNow = currentPx > 0 ? currentPx : latest.c;
  const ret4h = c4 && c4.c > 0 ? Math.log(pxNow / c4.c) : null;
  const ret24h = c24 && c24.c > 0 && latestT - c24.t >= 12 * 3600 * 1000 ? Math.log(pxNow / c24.c) : null;

  const rets = [];
  for (let i = Math.max(1, candles.length - 48); i < candles.length; i++) {
    const p0 = candles[i - 1].c;
    const p1 = candles[i].c;
    if (p0 > 0 && p1 > 0) rets.push(Math.log(p1 / p0));
  }
  let dailyVol = null;
  if (rets.length >= 6) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
    const dv = Math.sqrt(variance) * Math.sqrt(24);
    if (Number.isFinite(dv) && dv > 0) {
      dailyVol = clamp(dv, 0.012, 0.20);
    }
  }
  return { ret4h, ret24h, dailyVol, candleCount: candles.length };
}

/**
 * Select top-k longs and bottom-k shorts with rank hysteresis so incumbent legs are
 * only swapped out when a challenger clears SWAP_SCORE_MARGIN (z-score).
 * Tiny dust positions (< 2% of equity) do not lock up a hysteresis slot.
 */
function selectLegsWithHysteresis(scored, k, positions = new Map(), equity = 0) {
  const activeK = Math.min(k, Math.floor(scored.length / 2));
  if (activeK <= 0) return { selLongs: [], selShorts: [] };

  const minIncumbentUsd = equity > 0 ? equity * 0.02 : 0;
  const isMaterialIncumbent = (sym, pos) => {
    if (!pos || !Number.isFinite(pos.qty) || pos.qty === 0) return false;
    if (minIncumbentUsd <= 0) return true;
    const item = scored.find((s) => s.symbol === sym);
    const px = Number.isFinite(pos.markPrice) && pos.markPrice > 0 ? pos.markPrice : (item?.markPx ?? 0);
    return px > 0 ? Math.abs(pos.qty * px) >= minIncumbentUsd : true;
  };

  const bySymbol = new Map(scored.map((s) => [s.symbol, s]));
  const incumbentLongs = [];
  const incumbentShorts = [];
  for (const [sym, pos] of positions.entries()) {
    const item = bySymbol.get(sym);
    if (!item || !isMaterialIncumbent(sym, pos)) continue;
    if (pos.qty > 0) incumbentLongs.push(item);
    else if (pos.qty < 0 && item.shortAllowed) incumbentShorts.push(item);
  }
  incumbentLongs.sort((a, b) => b.score - a.score);
  incumbentShorts.sort((a, b) => a.score - b.score);

  // Select longs (higher score is better).
  const selLongs = incumbentLongs.slice(0, activeK);
  const longSet = new Set(selLongs.map((x) => x.symbol));
  const longChallengers = scored.filter((x) => !longSet.has(x.symbol));
  let chIdx = 0;
  // Fill empty long slots first.
  while (selLongs.length < activeK && chIdx < longChallengers.length) {
    const next = longChallengers[chIdx++];
    selLongs.push(next);
    longSet.add(next.symbol);
  }
  // Consider replacing weakest incumbent long only if best challenger beats it by > SWAP_SCORE_MARGIN.
  selLongs.sort((a, b) => b.score - a.score);
  for (let i = selLongs.length - 1; i >= 0 && chIdx < longChallengers.length; i--) {
    const inc = selLongs[i];
    const isIncumbent = (positions.get(inc.symbol)?.qty ?? 0) > 0;
    if (!isIncumbent) continue;
    const ch = longChallengers[chIdx];
    if (ch && ch.score > inc.score + SWAP_SCORE_MARGIN) {
      longSet.delete(inc.symbol);
      longSet.add(ch.symbol);
      selLongs[i] = ch;
      chIdx += 1;
    }
  }

  // Select shorts (lower score is better, non-overlapping with longs, shortable only).
  const selShorts = incumbentShorts.filter((x) => !longSet.has(x.symbol)).slice(0, activeK);
  const shortSet = new Set(selShorts.map((x) => x.symbol));
  const shortChallengers = scored
    .filter((x) => !longSet.has(x.symbol) && !shortSet.has(x.symbol) && x.shortAllowed)
    .sort((a, b) => a.score - b.score);
  let shIdx = 0;
  while (selShorts.length < activeK && shIdx < shortChallengers.length) {
    const next = shortChallengers[shIdx++];
    selShorts.push(next);
    shortSet.add(next.symbol);
  }
  selShorts.sort((a, b) => a.score - b.score);
  for (let i = selShorts.length - 1; i >= 0 && shIdx < shortChallengers.length; i--) {
    const inc = selShorts[i];
    const isIncumbent = (positions.get(inc.symbol)?.qty ?? 0) < 0;
    if (!isIncumbent) continue;
    const ch = shortChallengers[shIdx];
    if (ch && ch.score < inc.score - SWAP_SCORE_MARGIN) {
      shortSet.delete(inc.symbol);
      shortSet.add(ch.symbol);
      selShorts[i] = ch;
      shIdx += 1;
    }
  }

  const finalK = Math.min(selLongs.length, selShorts.length);
  return {
    selLongs: selLongs.slice(0, finalK),
    selShorts: selShorts.slice(0, finalK),
  };
}

/** Compute funding-carry + 1h-candle vol-adjusted momentum scores & dollar-neutral targets. */
export function computeTargetPortfolio({
  market,
  pstate,
  equity,
  maxGrossLeverage,
  maxOrderFrac = HARD_MAX_ORDER_FRAC,
  venueSpecs,
  candlesBySymbol = new Map(),
  positions = new Map(),
  nowMs = Date.now(),
}) {
  const activeSymbols = [];
  const rawFundingCarry = new Map();
  const rawPremiumCarry = new Map();
  const rawMom = new Map();
  const volMap = new Map();
  const stats = new Map();

  for (const [symbol, m] of market.entries()) {
    const spec = venueSpecs?.get(symbol);
    if (venueSpecs && venueSpecs.size > 0 && (!spec || !spec.tradable)) continue;
    if (m.dayNtlVlm < 250_000) continue; // Liquid perps only

    // Skip legs cooling down from a recent trailing profit lock exit (unless already holding).
    const posQty = positions.get(symbol)?.qty ?? 0;
    const trailCd = Number(pstate?.trailExitCooldownUntil?.[symbol] ?? 0);
    if (posQty === 0 && trailCd > nowMs) continue;

    const series = pstate?.history?.[symbol] ?? [];
    const cm = candleMetrics(candlesBySymbol?.get(symbol), m.markPx);
    const ret4h = cm?.ret4h ?? logReturnLookback(series, 4 * 60 * 60 * 1000, m.prevDayPx, m.markPx);
    const ret24h = cm?.ret24h ?? (m.prevDayPx > 0 ? Math.log(m.markPx / m.prevDayPx) : 0);
    const dailyVol = cm?.dailyVol ?? realizedVolatility(series, ret24h);

    // Separate carry components so both are cleanly standardized across the universe.
    const fundingCarry = -m.funding * 24 * 365;
    const premiumCarry = -m.premium;
    // Historical 1h candle momentum: balanced 4h + 24h returns, vol-adjusted with exhaustion dampener.
    const rawDrift = 0.50 * ret4h + 0.50 * ret24h;
    const exhaustionDamp = Math.abs(ret24h) > 0.12 ? 0.55 : 1.0;
    const riskAdjMom = (rawDrift / dailyVol) * exhaustionDamp;

    activeSymbols.push(symbol);
    rawFundingCarry.set(symbol, fundingCarry);
    rawPremiumCarry.set(symbol, premiumCarry);
    rawMom.set(symbol, riskAdjMom);
    volMap.set(symbol, dailyVol);
    stats.set(symbol, {
      symbol,
      markPx: m.markPx,
      fundingHr: m.funding,
      fundingAprPct: m.funding * 24 * 365 * 100,
      premiumBps: m.premium * 10_000,
      ret4hPct: ret4h * 100,
      ret24hPct: ret24h * 100,
      dailyVolPct: dailyVol * 100,
      signalSource: cm ? `candles_1h(${cm.candleCount})` : 'rolling_fallback',
    });
  }

  const zFunding = zScoreMap(rawFundingCarry);
  const zPremium = zScoreMap(rawPremiumCarry);
  const zMom = zScoreMap(rawMom);
  const scored = activeSymbols.map((symbol) => {
    const zCarry = 0.75 * (zFunding.get(symbol) ?? 0) + 0.25 * (zPremium.get(symbol) ?? 0);
    const zm = zMom.get(symbol) ?? 0;
    const score = WEIGHT_CARRY * zCarry + WEIGHT_MOMENTUM * zm;
    const shortAllowed = venueSpecs?.get(symbol)?.shortable !== false;
    return {
      symbol,
      score,
      zCarry,
      zMom: zm,
      vol: volMap.get(symbol) ?? 0.03,
      shortAllowed,
      ...stats.get(symbol),
    };
  });

  scored.sort((a, b) => b.score - a.score);

  const targets = new Map();
  for (const s of activeSymbols) targets.set(s, 0);

  let effectiveGross = 0;
  let estNetCarryAprPct = 0;
  if (scored.length >= 2) {
    const k = Math.min(TARGET_LEGS_PER_SIDE, Math.floor(scored.length / 2));
    const { selLongs, selShorts } = selectLegsWithHysteresis(scored, k, positions, equity);
    const activeK = Math.min(selLongs.length, selShorts.length);

    if (activeK > 0) {
      const selectedVols = [...selLongs, ...selShorts].map((x) => x.vol);
      const avgVol = selectedVols.reduce((a, b) => a + b, 0) / selectedVols.length;
      const volScalar = avgVol > TARGET_DAILY_VOL_SCALE ? clamp(TARGET_DAILY_VOL_SCALE / avgVol, 0.45, 1.0) : 1.0;

      const maxLegFrac = clamp(maxOrderFrac, 0.02, HARD_MAX_ORDER_FRAC);
      const rawSideBudget = equity * clamp(maxGrossLeverage * volScalar, 0.1, HARD_MAX_GROSS_LEVERAGE) * 0.5;
      const sideBudgetCap = equity * maxLegFrac * activeK;
      const sideBudget = Math.min(rawSideBudget, sideBudgetCap);

      const assignSide = (legs, sign) => {
        const invVols = legs.map((l) => 1 / Math.max(0.012, l.vol));
        const invSum = invVols.reduce((a, b) => a + b, 0);
        const cap = equity * maxLegFrac;
        let alloc = invVols.map((w) => sideBudget * (w / invSum));
        // Water-filling cap so no single leg exceeds maxLegFrac while side total stays exact.
        for (let iter = 0; iter < legs.length; iter++) {
          let excess = 0;
          let freeIdx = [];
          for (let i = 0; i < alloc.length; i++) {
            if (alloc[i] > cap) {
              excess += alloc[i] - cap;
              alloc[i] = cap;
            } else if (alloc[i] < cap - 1e-6) {
              freeIdx.push(i);
            }
          }
          if (excess <= 1e-6 || freeIdx.length === 0) break;
          const freeSum = freeIdx.reduce((a, i) => a + invVols[i], 0);
          for (const i of freeIdx) {
            alloc[i] += excess * (invVols[i] / freeSum);
          }
        }
        for (let i = 0; i < legs.length; i++) {
          const notional = sign * alloc[i];
          targets.set(legs[i].symbol, notional);
          estNetCarryAprPct += (-notional / equity) * legs[i].fundingAprPct;
        }
      };
      assignSide(selLongs, 1);
      assignSide(selShorts, -1);
      effectiveGross = (sideBudget * 2) / equity;
    }
  }

  return { targets, scored, effectiveGross, estNetCarryAprPct };
}

function updateCircuitBreakers(pstate, equity, nowMs) {
  const today = utcDayKey(nowMs);
  if (pstate.utcDay !== today) {
    pstate.utcDay = today;
    pstate.dayOpenEquity = equity;
    pstate.haltedDay = null;
    pstate.haltReason = null;
    pstate.dailyOrderCount = 0;
  }
  if (pstate.dayOpenEquity === null || pstate.dayOpenEquity <= 0) {
    pstate.dayOpenEquity = equity;
  }
  if (pstate.peakEquity === null || equity > pstate.peakEquity) {
    pstate.peakEquity = equity;
  }

  const dailyDd = (equity - pstate.dayOpenEquity) / pstate.dayOpenEquity;
  const peakDd = (equity - pstate.peakEquity) / pstate.peakEquity;

  if (pstate.haltedDay !== today) {
    if (dailyDd <= -DAILY_DRAWDOWN_LIMIT) {
      pstate.haltedDay = today;
      pstate.haltReason = `daily_drawdown ${(dailyDd * 100).toFixed(2)}% <= -${(DAILY_DRAWDOWN_LIMIT * 100).toFixed(2)}%`;
    } else if (peakDd <= -PEAK_DRAWDOWN_LIMIT) {
      pstate.haltedDay = today;
      pstate.haltReason = `peak_drawdown ${(peakDd * 100).toFixed(2)}% <= -${(PEAK_DRAWDOWN_LIMIT * 100).toFixed(2)}%`;
    }
  }

  return {
    halted: pstate.haltedDay === today,
    haltReason: pstate.haltReason,
    dailyDd,
    peakDd,
  };
}

/** Track leg-level peak unrealized return % and return symbols triggered for trailing profit lock exit. */
export function evaluateTrailingProfitLocks(pstate, positions, market) {
  if (!pstate.legPeakPnlPct || typeof pstate.legPeakPnlPct !== 'object') {
    pstate.legPeakPnlPct = {};
  }
  const triggered = new Set();
  const heldSymbols = new Set();

  for (const [symbol, pos] of positions.entries()) {
    if (!pos || !Number.isFinite(pos.qty) || pos.qty === 0) continue;
    heldSymbols.add(symbol);
    const m = market.get(symbol);
    const markPx = Number.isFinite(pos.markPrice) && pos.markPrice > 0 ? pos.markPrice : (m?.markPx ?? 0);
    const avgCost = Number.isFinite(pos.avgCost) && pos.avgCost > 0 ? pos.avgCost : 0;
    if (!(markPx > 0) || !(avgCost > 0)) continue;

    const unrealPct = pos.qty > 0
      ? (markPx - avgCost) / avgCost
      : (avgCost - markPx) / avgCost;
    const prevPeak = Number(pstate.legPeakPnlPct[symbol] ?? unrealPct);
    const peak = Math.max(prevPeak, unrealPct);
    pstate.legPeakPnlPct[symbol] = peak;

    if (peak >= TRAIL_ARM_PCT && unrealPct <= peak - TRAIL_LOCK_GIVEBACK) {
      triggered.add(symbol);
    }
  }

  for (const sym of Object.keys(pstate.legPeakPnlPct)) {
    if (!heldSymbols.has(sym)) {
      delete pstate.legPeakPnlPct[sym];
    }
  }
  return triggered;
}

/** Compute passive maker limit price anchored at Hyperliquid BBO (or +/- 2 bps mark fallback). */
function pickPassiveLimitPrice({ side, marketQuote, bboQuote, priceIncrement }) {
  const bestBid = bboQuote?.bestBid ?? marketQuote.bestBid;
  const bestAsk = bboQuote?.bestAsk ?? marketQuote.bestAsk;
  let anchor;
  if (side === 'buy') {
    anchor = Number.isFinite(bestBid) && bestBid > 0
      ? bestBid
      : marketQuote.markPx * (1 - MAKER_FALLBACK_OFFSET);
  } else {
    anchor = Number.isFinite(bestAsk) && bestAsk > 0
      ? bestAsk
      : marketQuote.markPx * (1 + MAKER_FALLBACK_OFFSET);
  }
  return formatHyperliquidLimitPrice(anchor, priceIncrement, side);
}

function buildOrderPlan({
  targets,
  positions,
  market,
  bboBySymbol = new Map(),
  openOrdersBySymbol = new Map(),
  venueSpecs,
  pstate,
  equity,
  commit8,
  maxOrderFrac,
  halted,
  trailingStops = new Set(),
  nowMs,
}) {
  const orders = [];
  const allSymbols = new Set([...targets.keys(), ...positions.keys()]);
  const rampMode = !halted && pstate.estimatedFills < MIN_FILLS_TARGET;
  const maxOrderNotional = equity * clamp(maxOrderFrac, 0.02, HARD_MAX_ORDER_FRAC);
  const minDelta = Math.max(REBALANCE_MIN_USD, equity * (rampMode ? RAMP_MIN_FRAC : REBALANCE_MIN_FRAC));
  let plannedToday = Number(pstate.dailyOrderCount ?? 0);
  const capEnforced = !rampMode && pstate.estimatedFills >= MIN_FILLS_TARGET;

  for (const symbol of allSymbols) {
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    const m = market.get(symbol);
    if (!m) continue;
    const spec = venueSpecs?.get(symbol);
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const absHeldQty = Math.abs(pos.qty);

    // Strict tradable symbol intersection: never submit orders for unlisted symbols.
    if (venueSpecs && venueSpecs.size > 0 && !spec && absHeldQty === 0) continue;

    // Avoid duplicate resting open orders on the same symbol (except emergency circuit-breaker flatten).
    const isEmergencyClose = halted && absHeldQty > 0;
    if (!isEmergencyClose && openOrdersBySymbol.has(symbol)) continue;

    const qtyDecimals = spec?.qtyDecimals ?? m.szDecimals;
    const priceIncrement = spec?.priceIncrement ?? m.priceIncrement ?? DEFAULT_PRICE_INCREMENTS[m.coin] ?? null;
    const minQty = Math.max(spec?.minQty ?? 0, m.minQty);
    const mult = spec?.multiplier ?? m.multiplier ?? 1;
    const unitValue = m.markPx * mult;
    if (!(unitValue > 0)) continue;

    const isTrailingStop = !halted && absHeldQty > 0 && trailingStops.has(symbol);
    const currentNotional = pos.qty * unitValue;
    const targetNotional = halted || isTrailingStop ? 0 : (targets.get(symbol) ?? 0);

    const lastAt = Number(pstate.lastOrderAt[symbol] ?? 0);
    const cooldownMs = rampMode ? RAMP_COOLDOWN_MS : STEADY_COOLDOWN_MS;
    const isSignFlip = absHeldQty > 0 && targetNotional !== 0 && Math.sign(pos.qty) !== Math.sign(targetNotional);
    const isFullClose = absHeldQty > 0 && (targetNotional === 0 || isSignFlip);

    // Enforce daily order cap on routine orders once MIN_FILLS_TARGET is met.
    if (capEnforced && !isEmergencyClose && !isTrailingStop && plannedToday >= MAX_ORDERS_PER_UTC_DAY) {
      continue;
    }

    if (!isEmergencyClose && !isTrailingStop && !isFullClose && nowMs - lastAt < cooldownMs) {
      continue;
    }

    if (isFullClose) {
      // Exact close using held quantity string (positive) + position_effect: "close".
      const closeQtyText = pos.qtyText.replace(/^-/, '');
      if (!(Number(closeQtyText) > 0)) continue;
      const side = pos.qty > 0 ? 'sell' : 'buy';
      pstate.seq += 1;
      const order = {
        client_order_id: `mf1.${commit8}.${pstate.seq}`,
        symbol,
        asset_class: ASSET_CLASS,
        side,
        type: isEmergencyClose ? 'market' : 'limit',
        qty: closeQtyText,
        position_effect: 'close',
        time_in_force: TIME_IN_FORCE,
      };
      if (!isEmergencyClose) {
        order.limit_price = pickPassiveLimitPrice({
          side,
          marketQuote: m,
          bboQuote: bboBySymbol.get(symbol),
          priceIncrement,
        });
      }
      assertPerpOrder(order);
      plannedToday += 1;
      orders.push({
        order,
        reason: isEmergencyClose
          ? 'circuit_breaker_flatten'
          : isTrailingStop
            ? 'trailing_profit_lock'
            : isSignFlip
              ? 'flip_close_first'
              : 'exit_flat',
        targetNotional,
        currentNotional,
        markPx: m.markPx,
      });
      continue;
    }

    const rawDelta = targetNotional - currentNotional;
    if (Math.abs(rawDelta) < minDelta) continue;

    // During day-1 ramp, scale each open leg gently in 1/3 tranches to hit window_fills >= 10 organically.
    let stepNotional = rawDelta;
    if (rampMode && Math.abs(targetNotional) > 0 && Math.sign(rawDelta) === Math.sign(targetNotional)) {
      const trancheCap = Math.abs(targetNotional) / RAMP_TRANCHES;
      if (Math.abs(stepNotional) > trancheCap) {
        stepNotional = Math.sign(stepNotional) * trancheCap;
      }
    }

    // Hard single-order cap (strictly below predicted.gg 25% limit).
    if (Math.abs(stepNotional) > maxOrderNotional) {
      stepNotional = Math.sign(stepNotional) * maxOrderNotional;
    }

    const qtyNum = Math.abs(stepNotional) / unitValue;
    const qtyStr = floorToDecimals(qtyNum, qtyDecimals);
    if (!(Number(qtyStr) >= minQty) || !(Number(qtyStr) > 0)) continue;

    // Only allow opens on tradable symbols (close_only can only reduce).
    const isIncreasing = Math.abs(currentNotional + stepNotional) > Math.abs(currentNotional);
    if (isIncreasing && venueSpecs && venueSpecs.size > 0 && (!spec || !spec.tradable)) continue;
    if (stepNotional < 0 && isIncreasing && spec && !spec.shortable) continue;

    const side = stepNotional > 0 ? 'buy' : 'sell';
    const limitPrice = pickPassiveLimitPrice({
      side,
      marketQuote: m,
      bboQuote: bboBySymbol.get(symbol),
      priceIncrement,
    });

    pstate.seq += 1;
    const order = {
      client_order_id: `mf1.${commit8}.${pstate.seq}`,
      symbol,
      asset_class: ASSET_CLASS,
      side,
      type: 'limit',
      limit_price: limitPrice,
      qty: qtyStr,
      time_in_force: TIME_IN_FORCE,
    };
    if (!isIncreasing && absHeldQty > 0) {
      order.position_effect = 'close';
    }
    assertPerpOrder(order);
    plannedToday += 1;
    orders.push({
      order,
      reason: rampMode ? 'day1_ramp_tranche' : isIncreasing ? 'rebalance_add' : 'rebalance_trim',
      targetNotional,
      currentNotional,
      markPx: m.markPx,
      limitPrice,
      notionalUsd: Number(qtyStr) * unitValue,
    });
  }

  return orders;
}

function parseCliArgs(argv) {
  const args = { dryRun: false, commit8: null, equity: null, once: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--once') args.once = true;
    else if (a === '--commit8' && argv[i + 1]) args.commit8 = argv[++i];
    else if (a === '--equity' && argv[i + 1]) args.equity = Number(argv[++i]);
  }
  return args;
}

async function runDryRun(config, pstate) {
  const nowMs = Date.now();
  const [market, candlesBySymbol, bboBySymbol] = await Promise.all([
    fetchHyperliquidMarket(config.symbols),
    fetchHyperliquidCandles(config.symbols, config.candleCache, nowMs),
    fetchHyperliquidBbo(config.symbols),
  ]);
  if (market.size < 2) {
    throw new Error(`Insufficient live Hyperliquid perp quotes: got ${market.size}`);
  }
  updatePriceHistory(pstate, market, nowMs, config.pollSec);
  const equity = config.dryRunEquity;
  const breaker = updateCircuitBreakers(pstate, equity, nowMs);
  const { targets, scored, effectiveGross, estNetCarryAprPct } = computeTargetPortfolio({
    market,
    pstate,
    equity,
    maxGrossLeverage: config.maxGrossLeverage,
    maxOrderFrac: config.maxOrderFrac,
    venueSpecs: null,
    candlesBySymbol,
    positions: new Map(),
    nowMs,
  });
  const plan = buildOrderPlan({
    targets,
    positions: new Map(),
    market,
    bboBySymbol,
    openOrdersBySymbol: new Map(),
    venueSpecs: null,
    pstate,
    equity,
    commit8: config.commit8,
    maxOrderFrac: config.maxOrderFrac,
    halted: breaker.halted,
    trailingStops: new Set(),
    nowMs,
  });

  const longSum = [...targets.values()].filter((v) => v > 0).reduce((a, b) => a + b, 0);
  const shortSum = [...targets.values()].filter((v) => v < 0).reduce((a, b) => a + b, 0);
  const summary = {
    mode: 'dry-run-v2-maker',
    timestamp: new Date(nowMs).toISOString(),
    equity,
    symbolsQueried: config.symbols.length,
    symbolsQuoted: market.size,
    candleFeedsLoaded: candlesBySymbol.size,
    bboFeedsLoaded: bboBySymbol.size,
    longNotional: Number(longSum.toFixed(2)),
    shortNotional: Number(shortSum.toFixed(2)),
    netNotional: Number((longSum + shortSum).toFixed(2)),
    grossLeverage: Number(((longSum + Math.abs(shortSum)) / equity).toFixed(4)),
    effectiveGrossTarget: Number(effectiveGross.toFixed(4)),
    estNetCarryAprPct: Number(estNetCarryAprPct.toFixed(2)),
    perpGuardPassed: plan.every((p) => PERP_SYMBOL_RE.test(p.order.symbol) && p.order.asset_class === ASSET_CLASS),
    allOrdersMakerLimit: plan.every((p) => p.order.type === 'limit' && isHyperliquidPriceValid(p.order.limit_price)),
    circuitBreaker: breaker,
    ranking: scored.map((s) => ({
      symbol: s.symbol,
      markPx: s.markPx,
      fundingAprPct: Number(s.fundingAprPct.toFixed(2)),
      premiumBps: Number(s.premiumBps.toFixed(2)),
      ret4hPct: Number(s.ret4hPct.toFixed(2)),
      ret24hPct: Number(s.ret24hPct.toFixed(2)),
      dailyVolPct: Number(s.dailyVolPct.toFixed(2)),
      signalSource: s.signalSource,
      score: Number(s.score.toFixed(3)),
      targetNotional: Number((targets.get(s.symbol) ?? 0).toFixed(2)),
    })),
    plannedOrders: plan.map((p) => ({
      reason: p.reason,
      order: p.order,
      estNotionalUsd: Number((Number(p.order.qty) * Number(p.order.limit_price ?? p.markPx)).toFixed(2)),
      equityPct: Number(((Number(p.order.qty) * Number(p.order.limit_price ?? p.markPx)) / equity * 100).toFixed(2)),
    })),
  };
  console.log(JSON.stringify(summary, null, 2));
}

/** Cancel stale unfilled resting limit orders (age >= STALE_ORDER_MS) or all open orders when halted. */
async function manageOpenOrders(config, pstate, nowMs, halted) {
  const activeBySymbol = new Map();
  let items = [];
  try {
    const res = await apiJson(config.baseUrl, config.apiKey, '/v1/orders?status=open&limit=200');
    items = Array.isArray(res.items) ? res.items : [];
  } catch (err) {
    console.warn(`[${new Date().toISOString()}] open orders fetch skipped: ${err.message}`);
    return activeBySymbol;
  }

  const seenIds = new Set();
  for (const ord of items) {
    const sym = String(ord.symbol ?? '');
    if (!PERP_SYMBOL_RE.test(sym)) continue;
    const id = String(ord.id ?? '');
    if (!id) continue;
    seenIds.add(id);

    const parsedTs = Date.parse(String(ord.accepted_at ?? ord.updated_at ?? ''));
    const trackedTs = Number(pstate.openOrderSentAt?.[id] ?? 0);
    const bornMs = Number.isFinite(parsedTs) && parsedTs > 0
      ? parsedTs
      : (trackedTs > 0 ? trackedTs : nowMs);
    pstate.openOrderSentAt[id] = bornMs;
    const ageMs = nowMs - bornMs;

    if (halted || ageMs >= STALE_ORDER_MS) {
      try {
        await apiJson(config.baseUrl, config.apiKey, `/v1/orders/${encodeURIComponent(id)}`, { method: 'DELETE' }, 2);
        delete pstate.openOrderSentAt[id];
        console.log(
          `[${new Date().toISOString()}] cancelled ${halted ? 'cb_halt' : 'stale'} open order id=${id} symbol=${sym} age_s=${Math.round(ageMs / 1000)}`,
        );
      } catch (err) {
        console.warn(`[${new Date().toISOString()}] cancel failed id=${id} symbol=${sym}: ${err.message}`);
        activeBySymbol.set(sym, ord);
      }
      continue;
    }

    activeBySymbol.set(sym, ord);
  }

  for (const id of Object.keys(pstate.openOrderSentAt)) {
    if (!seenIds.has(id)) {
      delete pstate.openOrderSentAt[id];
    }
  }
  return activeBySymbol;
}

/** Reconcile local perp fill counter with live predicted.gg /v1/fills endpoint. */
async function reconcileFillsCount(config, pstate) {
  try {
    const res = await apiJson(config.baseUrl, config.apiKey, '/v1/fills?limit=100');
    const items = Array.isArray(res.items) ? res.items : [];
    const perpFills = items.filter((f) => PERP_SYMBOL_RE.test(String(f.symbol ?? ''))).length;
    if (perpFills > pstate.estimatedFills || items.length < 100) {
      pstate.estimatedFills = perpFills;
    }
    config.fillsReconciledAt = Date.now();
  } catch (err) {
    console.warn(`[${new Date().toISOString()}] fills reconcile skipped: ${err.message}`);
  }
}

async function stepLive(config, pstate) {
  const nowMs = Date.now();
  if (!config.venueSpecs || nowMs - config.venueSpecsAt > INSTRUMENTS_REFRESH_MS) {
    try {
      await refreshVenueInstruments(config);
    } catch (err) {
      console.warn(`[${new Date().toISOString()}] instruments refresh skipped: ${err.message}`);
    }
  }
  if (
    pstate.estimatedFills < MIN_FILLS_TARGET &&
    nowMs - (config.fillsReconciledAt ?? 0) > FILLS_RECONCILE_MS
  ) {
    await reconcileFillsCount(config, pstate);
  }

  const tradableCandidates = filterTradableSymbols(config.symbols, config.venueSpecs);
  const [account, posList] = await Promise.all([
    apiJson(config.baseUrl, config.apiKey, '/v1/account'),
    apiJson(config.baseUrl, config.apiKey, '/v1/positions'),
  ]);

  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }

  const positions = new Map();
  const heldSymbols = [];
  for (const p of posList.items ?? []) {
    const sym = String(p.symbol ?? '');
    if (!PERP_SYMBOL_RE.test(sym)) continue;
    const qtyNum = Number(p.qty ?? 0);
    if (!Number.isFinite(qtyNum) || qtyNum === 0) continue;
    heldSymbols.push(sym);
    positions.set(sym, {
      qty: qtyNum,
      qtyText: String(p.qty ?? '0'),
      avgCost: Number(p.avg_cost ?? 0) || 0,
      markPrice: Number(p.mark_price ?? 0) || 0,
      unrealizedPnl: Number(p.unrealized_pnl ?? 0) || 0,
    });
  }

  const querySymbols = [...new Set([...tradableCandidates, ...heldSymbols])];
  if (querySymbols.length === 0) {
    console.warn(`[${new Date().toISOString()}] no tradable crypto perps after venue intersection, skipping tick`);
    return;
  }

  const [market, candlesBySymbol, bboBySymbol] = await Promise.all([
    fetchHyperliquidMarket(querySymbols),
    fetchHyperliquidCandles(tradableCandidates, config.candleCache, nowMs),
    fetchHyperliquidBbo(querySymbols),
  ]);

  if (market.size < 2 && heldSymbols.length === 0) {
    console.warn(`[${new Date().toISOString()}] insufficient Hyperliquid quotes (${market.size}), skipping tick`);
    return;
  }

  updatePriceHistory(pstate, market, nowMs, config.pollSec);
  const breaker = updateCircuitBreakers(pstate, equity, nowMs);
  if (breaker.halted) {
    console.warn(`[${new Date().toISOString()}] CIRCUIT BREAKER ACTIVE (${breaker.haltReason}) — flattening`);
  }

  const openOrdersBySymbol = await manageOpenOrders(config, pstate, nowMs, breaker.halted);
  const trailingStops = breaker.halted ? new Set() : evaluateTrailingProfitLocks(pstate, positions, market);

  const { targets } = computeTargetPortfolio({
    market,
    pstate,
    equity,
    maxGrossLeverage: config.maxGrossLeverage,
    maxOrderFrac: config.maxOrderFrac,
    venueSpecs: config.venueSpecs,
    candlesBySymbol,
    positions,
    nowMs,
  });

  const plan = buildOrderPlan({
    targets,
    positions,
    market,
    bboBySymbol,
    openOrdersBySymbol,
    venueSpecs: config.venueSpecs,
    pstate,
    equity,
    commit8: config.commit8,
    maxOrderFrac: config.maxOrderFrac,
    halted: breaker.halted,
    trailingStops,
    nowMs,
  });

  savePersistentState(config.stateFile, pstate);

  for (const item of plan) {
    assertPerpOrder(item.order);
    let accepted;
    try {
      accepted = await apiJson(
        config.baseUrl,
        config.apiKey,
        '/v1/orders',
        { method: 'POST', body: JSON.stringify(item.order) },
        3,
      );
    } catch (err) {
      const msg = String(err?.message ?? '');
      if (msg.includes('unknown_symbol') || msg.includes('not_tradable')) {
        const spec = config.venueSpecs?.get(item.order.symbol);
        if (spec) spec.tradable = false;
        config.venueSpecsAt = 0; // Force instruments refresh on next tick
      }
      console.error(`[${new Date().toISOString()}] ${item.order.symbol} refused (${item.order.client_order_id}): ${msg}`);
      continue;
    }
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const status = accepted.order?.status ?? 'accepted';
    const tsNow = Date.now();
    pstate.lastOrderAt[item.order.symbol] = tsNow;
    pstate.dailyOrderCount = Number(pstate.dailyOrderCount ?? 0) + 1;
    if (item.reason === 'trailing_profit_lock') {
      pstate.trailExitCooldownUntil[item.order.symbol] = tsNow + STEADY_COOLDOWN_MS;
      delete pstate.legPeakPnlPct[item.order.symbol];
    }
    if (orderId && (status === 'accepted' || status === 'new' || status === 'open' || status === 'partially_filled')) {
      pstate.openOrderSentAt[orderId] = tsNow;
    }
    if (status === 'filled' || status === 'partially_filled') {
      pstate.estimatedFills += 1;
    }
    savePersistentState(config.stateFile, pstate);
    const pxInfo = item.order.limit_price ? ` @${item.order.limit_price}` : ' @market';
    console.log(
      `[${new Date().toISOString()}] ${item.order.side} ${item.order.qty} ${item.order.symbol}${pxInfo} ` +
        `type=${item.order.type} reason=${item.reason} id=${item.order.client_order_id} order=${orderId} status=${status}`,
    );
  }
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const dryRun = cli.dryRun || process.env.DRY_RUN === '1';
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = dryRun ? '' : requiredEnv(['CT_API_KEY']);
  const commit8 = (cli.commit8 || (dryRun ? (process.env.RACE_COMMIT8?.trim() || '00000000') : requiredEnv(['RACE_COMMIT8']))).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? DEFAULT_SYMBOLS.join(','))
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => PERP_SYMBOL_RE.test(s));
  if (symbols.length < 2) {
    throw new Error('At least 2 valid <BASE>-PERP.HYPERLIQUID symbols are required');
  }

  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const maxGrossLeverage = clamp(Number(process.env.MAX_GROSS_LEVERAGE ?? '0.72') || 0.72, 0.10, HARD_MAX_GROSS_LEVERAGE);
  const maxOrderFrac = clamp(Number(process.env.MAX_ORDER_EQUITY_FRAC ?? '0.18') || 0.18, 0.02, HARD_MAX_ORDER_FRAC);
  const dryRunEquity = Number.isFinite(cli.equity) && cli.equity > 0
    ? cli.equity
    : Math.max(100, Number(process.env.DRY_RUN_EQUITY ?? '100000') || 100000);
  const runOnce = cli.once || process.env.ONCE === '1';
  const stateFile = dryRun
    ? null
    : resolve(process.env.STATE_FILE?.trim() || join(homedir(), '.northstar-perps-state.json'));

  const config = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec,
    maxGrossLeverage,
    maxOrderFrac,
    dryRunEquity,
    stateFile,
    venueSpecs: null,
    venueSpecsAt: 0,
    fillsReconciledAt: 0,
    candleCache: new Map(),
  };
  const pstate = loadPersistentState(stateFile);

  if (dryRun) {
    await runDryRun(config, pstate);
    return;
  }

  let stopping = false;
  const onSignal = (sig) => {
    console.log(`[${new Date().toISOString()}] received ${sig}, flushing state and exiting`);
    stopping = true;
    savePersistentState(config.stateFile, pstate);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  console.log(
    `Starting northstar-perps-alpha (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, ` +
      `symbols=${symbols.length}, commit8=${commit8}, maxGross=${maxGrossLeverage}, maxOrder=${maxOrderFrac}, state=${stateFile})`,
  );

  while (!stopping) {
    try {
      await stepLive(config, pstate);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce || stopping) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
