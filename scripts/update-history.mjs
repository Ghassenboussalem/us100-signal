// Builds data/sessions.json: for each past New York cash session, the % move from the 09:30 open
// to every 5-minute close. The website uses the last 14 full sessions for the noise band.
// Sources: Nasdaq-100 futures (NQ=F) from Yahoo (preferred), Hyperliquid xyz:XYZ100 as a fallback.
// Run: node scripts/update-history.mjs   (GitHub Actions runs it every weekday)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { annotate, clean, sessionMoves } from '../strategy.js';

const OUT = new URL('../data/sessions.json', import.meta.url);
const KEEP = 60;

async function yahoo() {
  for (const host of ['query1', 'query2']) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/NQ=F?interval=5m&range=60d`,
        { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const res = (await r.json()).chart.result[0];
      const q = res.indicators.quote[0];
      const bars = [];
      res.timestamp.forEach((t, i) => {
        if (q.open[i] == null || q.close[i] == null) return;
        bars.push({ t: t * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i] });
      });
      return bars;
    } catch (e) { console.warn('Yahoo', host, 'failed:', e.message); }
  }
  return [];
}

async function hyperliquid() {
  try {
    const now = Date.now();
    const r = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin: 'xyz:XYZ100', interval: '5m', startTime: now - 20 * 864e5, endTime: now } }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return (await r.json()).map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c }));
  } catch (e) { console.warn('Hyperliquid failed:', e.message); return []; }
}

let old = {};
try { old = JSON.parse(await readFile(OUT, 'utf8')).sessions || {}; } catch {}

const [nq, hl] = await Promise.all([yahoo(), hyperliquid()]);
const fromNq = sessionMoves(annotate(clean(nq)));
const fromHl = sessionMoves(annotate(clean(hl)));
const tag = (o, src) => Object.fromEntries(Object.entries(o).map(([d, s]) => [d, { src, ...s }]));

// Priority: fresh futures data > previously stored > Hyperliquid. Today's unfinished session is skipped.
const merged = { ...tag(fromHl, 'XYZ100'), ...old, ...tag(fromNq, 'NQ') };
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
for (const d of Object.keys(merged)) if (d >= today && !merged[d].full) delete merged[d];
const dates = Object.keys(merged).sort().slice(-KEEP);
const sessions = Object.fromEntries(dates.map((d) => [d, merged[d]]));

if (!dates.length) { console.error('No data at all, keeping old file.'); process.exit(0); }
await mkdir(new URL('../data/', import.meta.url), { recursive: true });
await writeFile(OUT, JSON.stringify({ updated: new Date().toISOString(), sessions }));
console.log(`Wrote ${dates.length} sessions (${dates[0]} .. ${dates.at(-1)}); NQ bars: ${nq.length}, HL bars: ${hl.length}`);
