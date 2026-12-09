import * as S from './strategy.js';

const API = 'https://api.hyperliquid.xyz/info';
const COINS = ['xyz:XYZ100', 'flx:USA100'];
const BAR = 300000;
const KEY = 'us100sig';
const DEF = { exit: 'simple', risk: 50, pointValue: 17, offset: 0, onePerDay: false };

const $ = (id) => document.getElementById(id);
let settings = { ...DEF, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
let coin = COINS[0], hist = {}, histUpdated = null, lastOk = 0, lastKey = null, alertsOn = false, audioCtx = null;
const raw = new Map(), nyCache = new Map();
let view = null; // last computed state
// Replay mode: app.html?at=2026-12-03T11:10 shows the page as it was at that New York time.
const AT_STR = new URLSearchParams(location.search).get('at');
let AT = null;
const NOW = () => AT ?? Date.now();
let chart = null, series = {};

// ---------- helpers ----------
const f1 = (x) => (x == null || !isFinite(x) ? '—' : x.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
const hm = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const localHM = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function nyToMs(date, min) {
  const now = Date.now(), p = S.ny(now);
  const offset = p.wall - Math.floor(now / 60000) * 60000; // NY wall clock minus real time
  return Date.parse(date + 'T00:00:00Z') + min * 60000 - offset;
}
const todayNY = () => S.ny(NOW()).date;
const localOf = (min) => localHM(nyToMs(todayNY(), min));
const save = () => localStorage.setItem(KEY, JSON.stringify(settings));

async function candles(start, end, c = coin) {
  const r = await fetch(API, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin: c, interval: '5m', startTime: start, endTime: end } }),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return (await r.json()).map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c }));
}

// ---------- startup ----------
async function init() {
  bindSettings();
  bindAlerts();
  document.querySelectorAll('.lt').forEach((el) => (el.textContent = localOf(+el.dataset.ny)));
  try {
    const r = await fetch('data/sessions.json?v=' + Date.now());
    const j = await r.json();
    hist = j.sessions || {}; histUpdated = j.updated;
  } catch (e) { console.warn('No history file', e); }

  if (AT_STR) {
    const [d, t] = AT_STR.split('T'); const [h, m] = t.split(':');
    AT = nyToMs(d, +h * 60 + +m);
    document.querySelector('.brand').insertAdjacentHTML('beforeend', ` <small class="muted">REPLAY ${AT_STR} NY</small>`);
  }
  const now = Date.now();
  for (const c of COINS) {
    try {
      const b = await candles(now - 18 * 864e5, now, c);
      if (b.length > 1000) { coin = c; b.forEach((x) => raw.set(x.t, x)); lastOk = Date.now(); break; }
    } catch (e) { console.warn(c, e); }
  }
  if (!raw.size) {
    setAction('wait', 'NO DATA', 'Could not load live prices. Check your internet connection; the page retries automatically.');
  }
  initChart();
  recompute();
  if (!AT) setInterval(poll, 15000);
  setInterval(clock, 1000);
  clock();
}

async function poll() {
  try {
    const now = Date.now();
    const b = await candles(now - 3 * 36e5, now);
    b.forEach((x) => raw.set(x.t, x));
    lastOk = Date.now();
    const keys = [...raw.keys()].sort((a, b) => a - b);
    for (const k of keys.slice(0, Math.max(0, keys.length - 6000))) raw.delete(k);
  } catch (e) { console.warn('poll failed', e); }
  recompute();
}

// ---------- core ----------
function recompute() {
  const now = NOW();
  const all = [...raw.values()].filter((b) => b.t <= now).sort((a, b) => a.t - b.t);
  if (all.length < 100) return;
  const closed = S.clean(all.filter((b) => b.t + BAR <= now));
  if (closed.length < 100) return;
  const price = AT ? closed[closed.length - 1].c : all[all.length - 1].c;
  for (const b of closed) {
    let p = nyCache.get(b.t);
    if (!p) { p = S.ny(b.t); nyCache.set(b.t, p); }
    b.date = p.date; b.min = p.min; b.cmin = p.min + 5; b.wall = p.wall;
  }
  const ind = S.indicators(closed);
  const ctx = S.buildContext(closed, hist);
  const trades = S.run(closed, ind, ctx, { trail: settings.exit === 'trail', onePerDay: settings.onePerDay });
  const last = S.check(closed, ind, ctx, closed.length - 1);
  view = { now, price, closed, ind, ctx, trades, last };
  renderAction(view);
  renderChecks(last);
  renderRecent(trades);
  renderChart(view);
  renderStatus(view);
}

function renderAction({ now, price, closed, trades, last, ctx }) {
  const nyNow = S.ny(now), today = nyNow.date;
  const lastBar = closed[closed.length - 1];
  const stale = now - (lastBar.t + BAR) > 12 * 60000;
  const lastT = trades[trades.length - 1];
  const open = lastT && lastT.exit === null && lastT.date === today ? lastT : null;
  const justClosed = trades.filter((t) => t.exit !== null && now - t.exitT < 10 * 60000).pop();
  const side = (t) => (t.dir > 0 ? 'BUY' : 'SELL');
  const box = $('trade-box');
  box.hidden = true;

  if (open) {
    const dist = Math.abs(open.entry - open.initStop);
    const lots = Math.floor((settings.risk / (dist * settings.pointValue)) * 100) / 100;
    const curR = ((price - open.entry) * open.dir) / dist;
    const moved = Math.abs(open.stop - open.initStop) > 0.05;
    if (open.pending) {
      setAction(open.dir > 0 ? 'buy' : 'sell', `${side(open)} NOW`,
        `All 5 conditions are true (candle closed ${hm(open.sig.cmin)} NY). Open the trade in xStation now.`, `entry-${open.sigT}`);
    } else {
      setAction(open.dir > 0 ? 'buy' : 'sell', `IN A ${side(open)} TRADE`,
        settings.exit === 'trail' && moved
          ? `Move your stop loss to ${f1(open.stop + settings.offset)} (XTB price). Close at 15:55 NY at the latest.`
          : `Keep the stop loss where it is. Close at 15:55 NY (${localOf(955)} your time) at the latest.`,
        `hold-${open.sigT}-${settings.exit === 'trail' ? Math.round(open.stop) : ''}`);
    }
    box.innerHTML = `
      <div><small>Action</small><b class="${open.dir > 0 ? 'g' : 'r'}">${side(open)} US100</b></div>
      <div><small>Volume</small><b>${lots >= 0.01 ? lots.toFixed(2) : '0.01'} lots</b></div>
      <div><small>${open.pending ? 'Price now (XTB est.)' : 'Entry (XTB est.)'}</small><b>${f1(open.entry + settings.offset)}</b></div>
      <div><small>Stop loss (XTB price)</small><b>${f1(open.stop + settings.offset)}</b></div>
      <div><small>Stop distance</small><b>${f1(dist)} pts</b></div>
      <div><small>Take profit</small><b>none</b></div>
      <div><small>Close at the latest</small><b>${localOf(955)}</b></div>
      <div><small>Trade now</small><b class="${curR >= 0 ? 'g' : 'r'}">${open.pending ? '—' : (curR >= 0 ? '+' : '') + curR.toFixed(2) + ' R'}</b></div>
      <div class="note">${lots < 0.01 ? '⚠️ Your risk amount is too small for 0.01 lots at this stop distance. Use 0.01 lots, or raise the risk setting.<br>' : ''}
      Risk ≈ ${settings.risk} per trade. ${settings.offset ? '' : 'Tip: use <b>Sync</b> in settings so the XTB prices match your screen. '}
      If the stop price in xStation is rejected, set the stop by distance instead: ${f1(dist)} points.</div>`;
    box.hidden = false;
  } else if (justClosed) {
    const why = justClosed.why === 'stop' ? 'Stop loss reached' : justClosed.why === '15:55 close' ? 'It is 15:55 New York time' : 'Session ended';
    setAction('exit', 'CLOSE YOUR TRADE NOW',
      `${why}. If your ${side(justClosed)} position is still open in xStation, close it. Result on this feed: ${(justClosed.r >= 0 ? '+' : '') + justClosed.r.toFixed(2)} R.`,
      `exit-${justClosed.sigT}`);
  } else if (!S.isTradingDay(today) || S.EARLY_CLOSE.has(today)) {
    setAction('wait', 'NO TRADING TODAY', S.EARLY_CLOSE.has(today) ? 'Early-close day on the US market.' : 'The US stock market is closed today (weekend or holiday).', 'closed');
  } else if (nyNow.min < S.RULES.winStart) {
    setAction('wait', 'WAIT', `Signals start at 9:40 New York time (${localOf(580)} your time).`, 'pre');
  } else if (nyNow.min >= S.RULES.winEnd) {
    setAction('wait', 'NO NEW TRADES TODAY', `New trades are only allowed until 15:00 New York time (${localOf(900)} your time). Come back tomorrow.`, 'post');
  } else {
    const nl = last.ready ? last.long.conds.filter(Boolean).length : 0;
    const ns = last.ready ? last.short.conds.filter(Boolean).length : 0;
    setAction('wait', 'WAIT — NO SIGNAL', `BUY: ${nl}/5 conditions true · SELL: ${ns}/5 conditions true. Checking again when the next candle closes.`, 'wait');
  }
  if (stale) $('action-sub').textContent += ' ⚠️ Live data is delayed, so don\'t trust this signal right now.';
}

function setAction(cls, label, sub, key) {
  const el = $('action');
  el.className = 'card action ' + cls;
  $('action-label').textContent = label;
  $('action-sub').textContent = sub;
  document.title = `${label} · US100 Signal`;
  if (key && lastKey !== null && key !== lastKey && /^(entry|exit|hold)/.test(key)) {
    el.classList.add('flash');
    if (!key.startsWith('hold') || settings.exit === 'trail') alert_(label, sub);
  }
  if (key) lastKey = key;
}

function renderChecks(s) {
  $('bar-time').textContent = s && s.cmin ? `· last candle closed ${hm(s.cmin)} NY` : '';
  for (const dir of ['long', 'short']) {
    const L = dir === 'long';
    const c = s.ready ? s[dir].conds : [false, false, false, false, false];
    const band = L ? s.up : s.lo;
    const items = [
      [L ? 'Above a rising average (EMA16)' : 'Below a falling average (EMA16)',
        s.ready ? `close ${f1(s.c)} vs EMA ${f1(s.ema)} · EMA 3 candles ago ${f1(s.ema3)}` : 'warming up…'],
      [L ? 'Breaks the 8-candle high' : 'Breaks the 8-candle low',
        s.ready ? `close ${f1(s.c)} vs ${L ? 'high' : 'low'} ${f1(L ? s.hh : s.ll)}` : ''],
      ['Efficiency ratio above 0.40', s.ready ? `ER20 = ${s.er.toFixed(2)}` : ''],
      [L ? 'Above the noise band' : 'Below the noise band',
        band != null ? `close ${f1(s.c)} vs ${L ? 'upper' : 'lower'} band ${f1(band)} (m = ${(s.m * 100).toFixed(2)}%)`
          : s.day ? 'band only exists during the NY session (needs 14 sessions of history)' : 'market closed'],
      ['Time between 9:40 and 15:00 NY', s.cmin ? `candle closed ${hm(s.cmin)} NY (${localOf(s.cmin)} your time)` : ''],
    ];
    $(L ? 'checks-long' : 'checks-short').innerHTML = items.map(([t, v], k) =>
      `<li class="${c[k] ? 'ok' : 'no'}"><span class="dot">${c[k] ? '✓' : k + 1}</span><span><span class="t">${t}</span><br><span class="v">${v}</span></span></li>`).join('');
  }
}

function renderRecent(trades) {
  const done = trades.filter((t) => t.entry != null);
  const st = S.stats(done);
  $('recent-summary').textContent = st.n
    ? `${st.n} finished trades on the last ~2 weeks of data · ${(st.winRate * 100).toFixed(0)}% winners · total ${(st.totalR >= 0 ? '+' : '') + st.totalR.toFixed(1)} R. A sample this small says very little; the video's results cover 1,000+ trades.`
    : 'No signals in the available data yet.';
  $('recent').querySelector('tbody').innerHTML = done.slice().reverse().map((t) => `
    <tr><td>${t.date.slice(5)}</td><td>${hm(t.sig.cmin)}</td>
    <td class="${t.dir > 0 ? 'g' : 'r'}">${t.dir > 0 ? 'BUY' : 'SELL'}</td>
    <td>${f1(t.entry)}</td><td>${t.exit != null ? f1(t.exit) + ' <span class="muted">(' + t.why + ')</span>' : '<i>open</i>'}</td>
    <td class="${(t.r ?? 0) >= 0 ? 'g' : 'r'}">${t.r != null ? (t.r >= 0 ? '+' : '') + t.r.toFixed(2) + ' R' : ''}</td></tr>`).join('');
}

function renderStatus({ closed, ctx }) {
  const ago = AT ? 0 : Math.round((Date.now() - lastOk) / 1000);
  const n = ctx.priorCount(todayNY());
  $('data-status').textContent = `Live feed ${coin} · updated ${ago}s ago · noise-band history: ${n} sessions${n < 14 ? ' ⚠️ (needs 14)' : ''}`;
  $('hist-info').textContent = histUpdated ? ` History file updated ${new Date(histUpdated).toLocaleString()}.` : '';
}

// ---------- chart ----------
function initChart() {
  if (!window.LightweightCharts) { $('chart').textContent = 'Chart library could not load.'; return; }
  const LC = window.LightweightCharts;
  chart = LC.createChart($('chart'), {
    layout: { background: { color: '#171d24' }, textColor: '#8b98a5' },
    grid: { vertLines: { color: '#1e262f' }, horzLines: { color: '#1e262f' } },
    timeScale: { timeVisible: true, secondsVisible: false, borderColor: '#2a3440' },
    rightPriceScale: { borderColor: '#2a3440' },
    crosshair: { mode: 0 },
    autoSize: true,
  });
  series.c = chart.addCandlestickSeries({ upColor: '#22c55e', downColor: '#ef4444', borderVisible: false, wickUpColor: '#22c55e', wickDownColor: '#ef4444' });
  series.ema = chart.addLineSeries({ color: '#f59e0b', lineWidth: 2, priceLineVisible: false, lastValueVisible: false });
  const band = { color: '#3b82f6', lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false };
  series.up = chart.addLineSeries(band);
  series.lo = chart.addLineSeries(band);
  series.stop = chart.addLineSeries({ color: '#ef4444', lineWidth: 1, lineStyle: 1, priceLineVisible: false, lastValueVisible: true });
}

let fitted = false;
function renderChart({ closed, ind, ctx, trades }) {
  if (!chart) return;
  const from = Math.max(0, closed.length - 420);
  const T = (b) => b.wall / 1000;
  const vis = closed.slice(from);
  series.c.setData(vis.map((b) => ({ time: T(b), open: b.o, high: b.h, low: b.l, close: b.c })));
  series.ema.setData(vis.map((b, k) => ({ time: T(b), value: ind.ema[from + k] })));
  const up = [], lo = [];
  const lastDate = closed[closed.length - 1].date;
  for (let i = from; i < closed.length; i++) {
    if (closed[i].date !== lastDate) continue; // band only for the current session
    const s = S.check(closed, ind, ctx, i);
    if (s.up != null) { up.push({ time: T(closed[i]), value: s.up }); lo.push({ time: T(closed[i]), value: s.lo }); }
  }
  series.up.setData(up); series.lo.setData(lo);
  const marks = [], stopLine = [];
  for (const t of trades) {
    if (t.sigIdx < from) continue;
    marks.push({ time: T(closed[t.sigIdx]), position: t.dir > 0 ? 'belowBar' : 'aboveBar', color: t.dir > 0 ? '#22c55e' : '#ef4444', shape: t.dir > 0 ? 'arrowUp' : 'arrowDown', text: t.dir > 0 ? 'BUY' : 'SELL' });
    if (t.exitIdx != null) marks.push({ time: T(closed[t.exitIdx]), position: t.dir > 0 ? 'aboveBar' : 'belowBar', color: '#f59e0b', shape: 'circle', text: `exit ${t.r >= 0 ? '+' : ''}${t.r.toFixed(1)}R` });
    if (t.exit === null && t.stop != null) {
      for (let i = t.sigIdx; i < closed.length; i++) stopLine.push({ time: T(closed[i]), value: t.stop });
    }
  }
  marks.sort((a, b) => a.time - b.time);
  series.c.setMarkers(marks);
  series.stop.setData(stopLine);
  if (!fitted) { chart.timeScale().setVisibleLogicalRange({ from: vis.length - 160, to: vis.length + 5 }); fitted = true; }
}

// ---------- clock ----------
function clock() {
  const now = NOW(), p = S.ny(now);
  $('clock-ny').textContent = hm(p.min) + ':' + String(new Date(now).getSeconds()).padStart(2, '0');
  $('clock-local').textContent = new Date(now).toLocaleTimeString();
  const left = BAR - (now % BAR);
  $('countdown').textContent = `${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}`;
  if (view) $('price').textContent = f1(view.price + (settings.offset || 0)) + (settings.offset ? ' (XTB est.)' : '');
  // make sure we evaluate right after each candle closes
  if (!AT && left > BAR - 1500 && raw.size) setTimeout(poll, 4000);
}

// ---------- settings + alerts ----------
function bindSettings() {
  const f = $('settings');
  f.exit.value = settings.exit; f.risk.value = settings.risk; f.pointValue.value = settings.pointValue; f.onePerDay.checked = settings.onePerDay;
  const upd = () => {
    settings.exit = f.exit.value;
    settings.risk = Math.max(1, +f.risk.value || DEF.risk);
    settings.pointValue = Math.max(0.01, +f.pointValue.value || DEF.pointValue);
    settings.onePerDay = f.onePerDay.checked;
    save(); recompute();
  };
  f.addEventListener('change', upd);
  $('btn-sync').addEventListener('click', () => {
    const x = +f.xtbPrice.value;
    if (!x || !view) return;
    settings.offset = +(x - view.price).toFixed(1);
    save(); showOffset(); recompute();
  });
  showOffset();
}
function showOffset() {
  $('offset-info').textContent = settings.offset
    ? `Synced: XTB is ${settings.offset > 0 ? '+' : ''}${settings.offset} points vs this feed. Prices shown are converted to XTB prices.`
    : "XTB's price differs a little from this feed. Sync once a day so the stop levels match your screen.";
}
function bindAlerts() {
  $('btn-alerts').addEventListener('click', async () => {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    await audioCtx.resume();
    if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
    alertsOn = true;
    $('btn-alerts').textContent = '🔔 Alerts on';
    $('btn-alerts').classList.add('on');
    beep();
  });
}
function beep() {
  if (!audioCtx) return;
  [0, 0.25, 0.5].forEach((d) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 880; g.gain.value = 0.15;
    o.connect(g).connect(audioCtx.destination);
    o.start(audioCtx.currentTime + d); o.stop(audioCtx.currentTime + d + 0.15);
  });
}
function alert_(title, body) {
  if (!alertsOn) return;
  beep();
  try { if (Notification.permission === 'granted') new Notification('US100: ' + title, { body }); } catch {}
}

init();
