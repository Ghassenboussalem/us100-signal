// Pure logic for the Telegram alert bot: given the time, the 5-minute bars and the noise-band
// history, work out what to tell the user. No network calls here, so it can be tested in Node.
import * as S from '../../strategy.js';

const BAR = 300000;

/** Exact UTC ms for a New York wall-clock time (handles summer/winter time). */
export function nyWallToMs(date, min) {
  const base = Date.parse(date + 'T00:00:00Z') + min * 60000;
  const guess = base + 5 * 3600000;
  const off = S.ny(guess).wall - guess;
  return base - off;
}

/** The two small price windows the bot needs: today from 04:00 NY, and the previous session's close. */
export function windows(now) {
  const today = S.ny(now).date, prev = S.prevTradingDay(today);
  return [
    [nyWallToMs(prev, 900), nyWallToMs(prev, 990)],
    [Math.min(nyWallToMs(today, 240), now - 6 * 3600000), now],
  ];
}

export function evaluate({ now, bars, hist }) {
  const closed = S.annotate(S.clean(bars.filter((b) => b.t + BAR <= now)));
  const ind = S.indicators(closed);
  const ctx = S.buildContext(closed, hist);
  const trades = S.run(closed, ind, ctx, { trail: false });
  const last = closed.length ? S.check(closed, ind, ctx, closed.length - 1) : null;
  const p = S.ny(now);
  const lastBar = closed[closed.length - 1];
  return {
    now, nyDate: p.date, nyMin: p.min,
    tradingDay: S.isTradingDay(p.date) && !S.EARLY_CLOSE.has(p.date),
    holiday: !S.isTradingDay(p.date), early: S.EARLY_CLOSE.has(p.date),
    stale: !lastBar || now - (lastBar.t + BAR) > 12 * 60000,
    price: bars.length ? bars[bars.length - 1].c : null,
    today: trades.filter((t) => t.date === p.date),
    last, historyOk: ctx.priorCount(p.date) >= S.RULES.lookback,
  };
}

// ---------- formatting ----------
const n0 = (x) => Math.round(x).toLocaleString('en-US');
const hm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
export function localTime(ms, tz) {
  return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz });
}
const nyToMs = (date, min) => nyWallToMs(date, min);
export function sizing(t, cfg) {
  const dist = Math.abs(t.entry - t.initStop);
  const raw = cfg.risk / (dist * cfg.pointValue);
  const lots = Math.max(0.01, Math.floor(raw * 100) / 100);
  return { dist, lots, riskMoney: lots * dist * cfg.pointValue, tooSmall: raw < 0.01 };
}

export function entryMessage(t, cfg, now) {
  const buy = t.dir > 0;
  const { dist, lots, riskMoney } = sizing(t, cfg);
  const side = buy ? 'BUY' : 'SELL';
  const stopApprox = t.entry + (buy ? -dist : dist) + cfg.offset;
  const close = localTime(nyToMs(t.date, S.RULES.flat, now), cfg.tz);
  return [
    `${buy ? '🟢' : '🔴'} <b>${side} US100 NOW</b>`,
    '',
    '<b>In the XTB app:</b>',
    '1. Search <b>US100</b> and open it',
    `2. Tap <b>${side}</b>`,
    `3. Volume: <b>${lots.toFixed(2)}</b> lots`,
    `4. Turn on <b>Stop Loss</b> and enter: <b>${n0(stopApprox)}</b>`,
    `   (exact rule: your ${buy ? 'buy' : 'sell'} price ${buy ? '−' : '+'} ${n0(dist)} points)`,
    cfg.synced ? null : '   ⚠️ Prices not synced yet: use the exact rule above. Send /sync later to fix this.',
    '5. Take Profit: leave it <b>OFF</b>',
    `6. Confirm the ${side}`,
    '',
    `💶 If the stop is hit you lose about <b>${cfg.currency}${n0(riskMoney)}</b>.`,
    `⏰ I'll tell you when to close: at <b>${close}</b> your time at the latest.`,
    '',
    `<i>Signal candle closed ${hm(t.sig.cmin)} New York time. Do it within 2 minutes. If you see this more than 5 minutes late, skip this trade.</i>`,
  ].filter((l) => l !== null).join('\n');
}

export function exitMessage(t, cfg) {
  const side = t.dir > 0 ? 'BUY' : 'SELL';
  const money = t.r * sizing(t, cfg).riskMoney;
  const res = `${t.r >= 0 ? '+' : '−'}${cfg.currency}${n0(Math.abs(money))} (${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)} R)`;
  if (t.why === 'stop') {
    return [
      '🛑 <b>Stop loss reached</b>',
      '',
      `Your US100 ${side} should already be closed by XTB automatically.`,
      '👉 Open the XTB app and check that there\'s <b>no open US100 position</b>. If one is still open, close it.',
      '',
      `Approximate result: ${res}`,
      t.r < 0 ? '<i>Losses like this are normal. Most trades lose a little and a few win big. Don\'t change anything.</i>' : '',
    ].join('\n');
  }
  return [
    '⏰ <b>CLOSE YOUR US100 TRADE NOW</b>',
    '',
    '<b>In the XTB app:</b> open your <b>open positions</b> → tap the US100 position → <b>Close</b>.',
    'Never keep it open overnight.',
    '',
    `Approximate result: ${res}`,
  ].join('\n');
}

export function startMessage(cfg, ev) {
  const a = localTime(nyToMs(ev.nyDate, S.RULES.winStart, ev.now), cfg.tz);
  const b = localTime(nyToMs(ev.nyDate, S.RULES.winEnd, ev.now), cfg.tz);
  return [
    '🔔 <b>US market is open. I\'m watching.</b>',
    `A signal can only come between <b>${a}</b> and <b>${b}</b> your time.`,
    'You don\'t need to do anything unless I send you <b>BUY NOW</b> or <b>SELL NOW</b>.',
    ev.historyOk ? '' : '⚠️ The noise-band history is incomplete today, so no signals can fire.',
  ].join('\n');
}

export function endMessage(ev) {
  const done = ev.today.filter((t) => t.exit !== null);
  if (!done.length) return '🌙 <b>Day over.</b> No trade today. That\'s normal: on most days there is no signal. See you tomorrow.';
  const tot = done.reduce((s, t) => s + t.r, 0);
  return `🌙 <b>Day over.</b> ${done.length} trade${done.length > 1 ? 's' : ''} today, total ${tot >= 0 ? '+' : ''}${tot.toFixed(2)} R. Make sure you have <b>no open US100 position</b> in XTB.`;
}

export function statusMessage(cfg, ev) {
  const open = ev.today.find((t) => t.exit === null);
  const lines = [];
  if (ev.stale && ev.tradingDay && ev.nyMin >= 570 && ev.nyMin < 960) lines.push('⚠️ Live data looks delayed right now.');
  if (open) {
    const { dist } = sizing(open, cfg);
    lines.push(`📈 <b>A ${open.dir > 0 ? 'BUY' : 'SELL'} trade is open</b> (signal ${hm(open.sig.cmin)} NY).`,
      `Stop distance ${n0(dist)} points. Keep it open until I say close, or the stop is hit.`);
  } else if (ev.holiday) lines.push('😴 The US market is closed today.');
  else if (ev.early) lines.push('😴 Early-close day in the US: no trading today.');
  else if (ev.nyMin < S.RULES.winStart) lines.push(`⏳ Waiting. Signals can start at ${localTime(nyToMs(ev.nyDate, S.RULES.winStart, ev.now), cfg.tz)} your time.`);
  else if (ev.nyMin >= S.RULES.winEnd) lines.push('✅ No new trades today (the window closed at 15:00 New York time).');
  else {
    const l = ev.last?.ready ? ev.last.long.conds.filter(Boolean).length : 0;
    const s = ev.last?.ready ? ev.last.short.conds.filter(Boolean).length : 0;
    lines.push(`👀 Watching. No signal right now (BUY ${l}/5, SELL ${s}/5 conditions true).`);
  }
  if (ev.price) lines.push(`US100 ≈ ${n0(ev.price + cfg.offset)}`);
  const done = ev.today.filter((t) => t.exit !== null);
  if (done.length) lines.push(`Today: ${done.length} finished trade(s), ${done.reduce((s, t) => s + t.r, 0).toFixed(2)} R.`);
  return lines.join('\n');
}

export const HELP = [
  '<b>How this works</b>',
  '',
  'I check the Nasdaq-100 every minute during the US session. I message you only when you need to act:',
  '',
  '🟢 <b>BUY NOW</b> / 🔴 <b>SELL NOW</b>: open the trade in the XTB app exactly as I describe (volume + stop loss, no take profit).',
  '⏰ <b>CLOSE NOW</b>: close the trade in the XTB app.',
  '🛑 <b>Stop loss reached</b>: XTB closed it for you; just check.',
  '',
  'Most days have no signal, and only about 4 in 10 trades win. The profit comes from a few big days, so follow every signal and don\'t skip any.',
  '',
  'Commands: /status = what\'s happening now · /sync 26450 = match my prices to your XTB app (type the US100 price you see there) · /help = this message · /stop = stop alerts · /start = turn alerts back on',
  '',
  '<i>Educational tool for a DEMO account. Not financial advice.</i>',
].join('\n');

/** Decide which alerts are due. `sent(key)` says if a key was already sent. Returns [{key, text}]. */
export function dueAlerts(ev, cfg, sent) {
  const out = [];
  if (ev.tradingDay && ev.nyMin >= S.RULES.open && ev.nyMin < S.RULES.open + 30) {
    const k = `start:${ev.nyDate}`;
    if (!sent(k)) out.push({ key: k, text: startMessage(cfg, ev) });
  }
  if (ev.stale && ev.tradingDay && ev.nyMin >= S.RULES.winStart && ev.nyMin < 960) {
    const k = `stale:${ev.nyDate}`;
    if (!sent(k)) out.push({ key: k, text: '⚠️ The live price feed is delayed right now, so I might miss signals. I\'ll keep trying.' });
  }
  for (const t of ev.today) {
    const ke = `entry:${t.sigT}`;
    // Only announce entries that are fresh (signal within the last 5 minutes).
    if (!sent(ke) && ev.now - t.sigT < 5 * 60000) out.push({ key: ke, text: entryMessage(t, cfg, ev.now) });
    if (t.exit !== null && sent(ke)) {
      const kx = `exit:${t.sigT}`;
      if (!sent(kx)) out.push({ key: kx, text: exitMessage(t, cfg) });
    }
  }
  if (ev.tradingDay && ev.nyMin >= 960 && ev.nyMin < 1000) {
    const k = `end:${ev.nyDate}`;
    if (!sent(k)) out.push({ key: k, text: endMessage(ev) });
  }
  return out;
}
