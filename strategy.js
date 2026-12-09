// strategy.js — the trading rules, as pure functions.
// Runs in the browser and in Node (used by the history script and the backtest).
//
// Rules (5-minute candles, New York time):
//  LONG when ALL are true on a completed candle:
//   1. close > EMA16 and EMA16 > EMA16 three candles earlier
//   2. close > highest high of the previous 8 candles
//   3. efficiency ratio ER20 > 0.40
//   4. close > upper noise band
//   5. candle closes between 09:40 and 15:00
//  SHORT is the mirror image.
//  Entry: market order right after the signal candle closes.
//  Stop: 2 x ATR14 from entry. Optional trailing stop 3.5 x ATR14 behind the best price.
//  Exit: stop, or 15:55 New York time at the latest.

export const RULES = {
  ema: 16, slopeLag: 3, channel: 8, erLen: 20, erMin: 0.40, atrLen: 14,
  stopAtr: 2.0, trailAtr: 3.5, lookback: 14, bandMult: 1.0,
  open: 570,       // 09:30 in minutes
  winStart: 580,   // 09:40 (candle close time)
  winEnd: 900,     // 15:00 (exclusive)
  flat: 955,       // 15:55
  warmup: 60,
};

// NYSE holidays and early closes (1 pm). Update every year.
export const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19',
  '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18',
  '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);
export const EARLY_CLOSE = new Set(['2026-11-27', '2026-12-24', '2027-11-26']);

const FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit',
});

// NY UTC-offset per UTC hour (DST switches on the hour), so Intl is called rarely (fast, also on Workers).
const OFFSETS = new Map();
function nyOffset(ms) {
  const hk = Math.floor(ms / 3600000);
  let off = OFFSETS.get(hk);
  if (off === undefined) {
    const o = {};
    for (const p of FMT.formatToParts(new Date(hk * 3600000))) o[p.type] = p.value;
    off = Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour % 24, +o.minute) - hk * 3600000;
    OFFSETS.set(hk, off);
  }
  return off;
}

/** New York calendar date, minute of day, and a "wall clock as UTC" timestamp (for charts). */
export function ny(ms) {
  let wall = ms + nyOffset(ms);
  wall -= ((wall % 60000) + 60000) % 60000;
  const d = new Date(wall);
  return { date: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes(), wall };
}

export function isTradingDay(date) {
  const d = new Date(date + 'T12:00:00Z').getUTCDay();
  return d > 0 && d < 6 && !HOLIDAYS.has(date);
}

export function prevTradingDay(date) {
  const d = new Date(date + 'T12:00:00Z');
  for (let k = 0; k < 10; k++) {
    d.setUTCDate(d.getUTCDate() - 1);
    const s = d.toISOString().slice(0, 10);
    if (isTradingDay(s)) return s;
  }
  return null;
}

/** Removes bad ticks: zero prices, and spikes more than 1% away from the neighbouring prices. */
export function clean(bars) {
  const out = [];
  for (const b0 of bars) {
    if (!(b0.o > 0 && b0.h > 0 && b0.l > 0 && b0.c > 0)) continue;
    const b = { ...b0 };
    const prev = out.length ? out[out.length - 1].c : null;
    if (prev) {
      if (Math.abs(b.c / prev - 1) > 0.05) continue;            // whole bar is garbage
      if (Math.abs(b.o / prev - 1) > 0.01 && Math.abs(b.c / prev - 1) < 0.01) b.o = prev;
    }
    const top = Math.max(b.o, b.c), bot = Math.min(b.o, b.c);
    if (b.h / top - 1 > 0.01 || b.h < top) b.h = top;
    if (1 - b.l / bot > 0.01 || b.l > bot) b.l = bot;
    out.push(b);
  }
  return out;
}

/** Adds New York date / minute fields to each bar {t,o,h,l,c} (t = open time in ms). */
export function annotate(bars) {
  for (const b of bars) {
    if (b.date) continue;
    const p = ny(b.t);
    b.date = p.date; b.min = p.min; b.cmin = p.min + 5; b.wall = p.wall;
  }
  return bars;
}

/**
 * For every cash session in the bars: absolute % move from the 09:30 open to the close of
 * each 5-minute candle (78 values, 09:35 ... 16:00). Used for the noise band.
 */
export function sessionMoves(bars) {
  const byDate = {};
  for (const b of bars) {
    if (b.min < RULES.open || b.min > 955 || !isTradingDay(b.date)) continue;
    (byDate[b.date] ||= []).push(b);
  }
  const out = {};
  for (const [d, arr] of Object.entries(byDate)) {
    const first = arr.find((b) => b.min === RULES.open);
    if (!first) continue;
    const mv = new Array(78).fill(null);
    for (const b of arr) mv[(b.min - RULES.open) / 5] = Math.abs(b.c / first.o - 1);
    const filled = mv.filter((x) => x !== null).length;
    for (let k = 1; k < 78; k++) if (mv[k] === null && mv[k - 1] !== null) mv[k] = mv[k - 1];
    out[d] = {
      full: !EARLY_CLOSE.has(d) && arr.some((b) => b.min === 955) && filled >= 70,
      mv: mv.map((x) => (x === null ? null : +x.toFixed(6))),
    };
  }
  return out;
}

/**
 * Context for the noise band. `hist` = sessions from data/sessions.json (real Nasdaq futures);
 * sessions found in the live bars fill any gaps.
 */
export function buildContext(bars, hist = {}) {
  const sessions = { ...sessionMoves(bars), ...hist };
  const full = Object.keys(sessions).filter((d) => sessions[d].full).sort();
  const O = {}, close = {};
  for (const b of bars) {
    if (!isTradingDay(b.date)) continue;
    if (b.min === RULES.open) O[b.date] = b.o;
    const last = EARLY_CLOSE.has(b.date) ? 775 : 955;
    if (b.min === last) close[b.date] = b.c;
  }
  const cache = {};
  return {
    sessions,
    O: (d) => O[d] ?? null,
    P: (d) => close[prevTradingDay(d)] ?? null,
    priorCount: (d) => full.filter((x) => x < d).length,
    m(d, idx) {
      const key = d + ':' + idx;
      if (key in cache) return cache[key];
      const prior = full.filter((x) => x < d).slice(-RULES.lookback);
      let v = null;
      if (prior.length === RULES.lookback) {
        let s = 0, ok = true;
        for (const p of prior) {
          const x = sessions[p].mv[idx];
          if (x == null) { ok = false; break; }
          s += x;
        }
        if (ok) v = s / RULES.lookback;
      }
      return (cache[key] = v);
    },
  };
}

/** EMA16, ATR14 (simple average of true range, like MetaTrader) and ER20. */
export function indicators(bars) {
  const n = bars.length, k = 2 / (RULES.ema + 1);
  const ema = new Array(n), atr = new Array(n).fill(null), er = new Array(n).fill(null), tr = new Array(n);
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    ema[i] = i === 0 ? b.c : b.c * k + ema[i - 1] * (1 - k);
    tr[i] = i === 0 ? b.h - b.l
      : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c));
    if (i >= RULES.atrLen - 1) {
      let s = 0;
      for (let j = i - RULES.atrLen + 1; j <= i; j++) s += tr[j];
      atr[i] = s / RULES.atrLen;
    }
    if (i >= RULES.erLen) {
      let path = 0;
      for (let j = i - RULES.erLen + 1; j <= i; j++) path += Math.abs(bars[j].c - bars[j - 1].c);
      er[i] = path === 0 ? 0 : Math.abs(b.c - bars[i - RULES.erLen].c) / path;
    }
  }
  return { ema, atr, er };
}

/** Checks all five conditions on completed bar i. */
export function check(bars, ind, ctx, i) {
  const b = bars[i];
  const base = { i, date: b.date, cmin: b.cmin, c: b.c };
  if (i < RULES.warmup) return { ...base, ready: false, long: { ok: false }, short: { ok: false } };
  const ema = ind.ema[i], ema3 = ind.ema[i - RULES.slopeLag], er = ind.er[i], atr = ind.atr[i];
  let hh = -Infinity, ll = Infinity;
  for (let j = i - RULES.channel; j < i; j++) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); }
  const day = isTradingDay(b.date) && !EARLY_CLOSE.has(b.date);
  const inWin = day && b.cmin >= RULES.winStart && b.cmin < RULES.winEnd;
  const idx = (b.cmin - RULES.open - 5) / 5;
  const O = ctx.O(b.date), P = ctx.P(b.date);
  let m = null, up = null, lo = null;
  if (day && idx >= 0 && idx < 78) {
    m = ctx.m(b.date, idx);
    if (m != null && O != null && P != null) {
      up = Math.max(O, P) * (1 + m * RULES.bandMult);
      lo = Math.min(O, P) * (1 - m * RULES.bandMult);
    }
  }
  const c = b.c;
  const L = [c > ema && ema > ema3, c > hh, er > RULES.erMin, up != null && c > up, inWin];
  const S = [c < ema && ema < ema3, c < ll, er > RULES.erMin, lo != null && c < lo, inWin];
  return {
    ...base, ready: true, ema, ema3, hh, ll, er, atr, m, O, P, up, lo, inWin, day,
    long: { conds: L, ok: L.every(Boolean) },
    short: { conds: S, ok: S.every(Boolean) },
  };
}

/**
 * Replays the strategy over the bars. Returns the list of trades; the last one may still be open
 * (exit === null). If a signal fires on the very last bar, that trade is `pending` (enter now).
 */
export function run(bars, ind, ctx, { trail = false, onePerDay = false } = {}) {
  const trades = [], used = {};
  let pos = null;
  for (let i = RULES.warmup; i < bars.length; i++) {
    const b = bars[i];
    if (pos) {
      if (i === pos.entryIdx) {
        pos.entry = b.o; pos.entryWall = b.wall;
        pos.stop = pos.initStop = b.o - pos.dir * RULES.stopAtr * pos.atr;
      }
      let exit = null, why = null, ei = i;
      if (b.date !== pos.date) { exit = bars[i - 1].c; why = 'session end'; ei = i - 1; }
      else if (pos.dir > 0 ? b.l <= pos.stop : b.h >= pos.stop) {
        exit = pos.dir > 0 ? Math.min(b.o, pos.stop) : Math.max(b.o, pos.stop); why = 'stop';
      } else if (b.cmin >= RULES.flat) { exit = b.c; why = '15:55 close'; }
      if (exit !== null) {
        Object.assign(pos, {
          exit, why, exitIdx: ei, exitWall: bars[ei].wall + 300000, exitT: bars[ei].t + 300000,
          r: ((exit - pos.entry) * pos.dir) / (RULES.stopAtr * pos.atr),
        });
        pos = null;
      } else if (trail) {
        const a = ind.atr[i];
        pos.stop = pos.dir > 0 ? Math.max(pos.stop, b.h - RULES.trailAtr * a)
          : Math.min(pos.stop, b.l + RULES.trailAtr * a);
      }
    }
    if (!pos && !(onePerDay && used[b.date])) {
      const s = check(bars, ind, ctx, i);
      if (s.ready && (s.long.ok || s.short.ok)) {
        pos = {
          dir: s.long.ok ? 1 : -1, date: b.date, sigIdx: i, sigT: b.t + 300000, sigWall: b.wall + 300000,
          entryIdx: i + 1, atr: s.atr, entry: null, stop: null, exit: null, sig: s,
        };
        used[b.date] = true;
        trades.push(pos);
      }
    }
  }
  if (pos && pos.entry === null) {
    const b = bars[bars.length - 1];
    pos.pending = true;
    pos.entry = b.c;
    pos.stop = pos.initStop = b.c - pos.dir * RULES.stopAtr * pos.atr;
  }
  return trades;
}

export function stats(trades) {
  const done = trades.filter((t) => t.exit !== null && t.r != null);
  const wins = done.filter((t) => t.r > 0).length;
  const total = done.reduce((s, t) => s + t.r, 0);
  const gw = done.filter((t) => t.r > 0).reduce((s, t) => s + t.r, 0);
  const gl = -done.filter((t) => t.r < 0).reduce((s, t) => s + t.r, 0);
  return { n: done.length, wins, winRate: done.length ? wins / done.length : 0, totalR: total, pf: gl ? gw / gl : null };
}
