// Sanity check: replays the rules on the last ~60 days of Nasdaq futures (Yahoo NQ=F)
// and on Hyperliquid xyz:XYZ100, and prints the trades.  Run: node scripts/backtest.mjs
import { annotate, clean, sessionMoves, buildContext, indicators, run, stats } from '../strategy.js';

const r = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/NQ=F?interval=5m&range=60d',
  { headers: { 'User-Agent': 'Mozilla/5.0' } });
const res = (await r.json()).chart.result[0];
const q = res.indicators.quote[0];
const nq = [];
res.timestamp.forEach((t, i) => {
  if (q.close[i] != null && q.open[i] != null) nq.push({ t: t * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] });
});
const nqc = annotate(clean(nq)); nq.length = 0; nq.push(...nqc);

const now = Date.now();
const hr = await fetch('https://api.hyperliquid.xyz/info', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ type: 'candleSnapshot', req: { coin: 'xyz:XYZ100', interval: '5m', startTime: now - 20 * 864e5, endTime: now } }),
});
const hl = (await hr.json()).map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c })).filter((b) => b.t + 3e5 <= now);
const hlc = clean(hl); hl.length = 0; hl.push(...hlc);
annotate(hl);

const hist = sessionMoves(nq);
const show = (name, bars, opts) => {
  const ind = indicators(bars);
  const ctx = buildContext(bars, hist);
  const tr = run(bars, ind, ctx, opts);
  const s = stats(tr);
  console.log(`\n== ${name} ${JSON.stringify(opts)}: ${s.n} trades, win ${(s.winRate * 100).toFixed(0)}%, total ${s.totalR.toFixed(1)}R, PF ${s.pf?.toFixed(2)}`);
  return tr;
};
const fmt = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const list = (tr) => tr.forEach((t) => console.log(
  `${fmt(t.sigT)}  ${t.dir > 0 ? 'BUY ' : 'SELL'} entry ${t.entry?.toFixed(1)}  exit ${t.exit?.toFixed(1) ?? 'open'} (${t.why ?? '-'})  ${t.r?.toFixed(2) ?? ''}R`));

const a = show('NQ futures', nq, { trail: true });
show('NQ futures', nq, { trail: false });
list(a);
const firstHl = hl[0].t;
const b = show('XYZ100 (Hyperliquid)', hl, { trail: true });
console.log('\nSame period on NQ:'); list(a.filter((t) => t.sigT > firstHl + 864e5 * 1));
console.log('\nOn XYZ100:'); list(b);
