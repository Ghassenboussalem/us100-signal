# US100 Trend Signal

A live signal page for an intraday Nasdaq-100 trend strategy on 5-minute candles. It tells you **when to BUY or SELL, where to put the stop loss, how many lots to trade, and when to close**. It was built for practising on a demo account (XTB xStation, instrument `US100`).

**Live site:** https://ghassenboussalem.github.io/us100-signal/

## The rules

BUY when a completed 5-minute candle meets all five conditions:
1. It closes above EMA16, and EMA16 is higher than it was 3 candles ago.
2. It closes above the highest high of the previous 8 candles.
3. Its efficiency ratio ER20 is above 0.40.
4. It closes above the upper noise band (the 14-session average move from the 9:30 open at this time of day).
5. It closes between 9:40 and 15:00 New York time.

SELL is the mirror image. The stop is 2 × ATR14, with an optional trailing stop at 3.5 × ATR14. Every trade is closed by 15:55 New York time.

## How it works

- `strategy.js`: the rules as pure functions. The same code runs in the browser and in Node.
- `app.js`: fetches live 5-minute candles in the browser from the public Hyperliquid API (`xyz:XYZ100`, which tracks the Nasdaq-100) and renders the signal.
- `scripts/update-history.mjs`: builds `data/sessions.json` (the noise-band history) from Nasdaq-100 futures. GitHub Actions runs it every weekday, then redeploys GitHub Pages.
- `scripts/backtest.mjs`: replays the rules on the last ~60 days. Run it with `node scripts/backtest.mjs`.

**Replay mode:** add `?at=2026-11-25T09:42` (New York time) to the URL to see what the page showed at that moment.

## Disclaimer

This is an educational tool for demo trading, not financial advice. The free data feed differs slightly from your broker's prices, and spreads and slippage aren't included.

## Telegram alerts (phone)

`worker/` is a free Cloudflare Worker. It runs every minute during the New York session, applies the same rules (simple exit), and sends Telegram messages: **BUY NOW / SELL NOW** (with lots and stop loss), **Stop loss reached**, **CLOSE NOW** at 15:55 New York time, plus a short "market open" and "day over" message. Commands: `/status`, `/help`, `/start`, `/stop`.

Test it on a past day: `node worker/test.mjs 2026-11-25` (prints every message the bot would have sent).

Setup (one time):
```
cd worker
npx wrangler login
npx wrangler kv namespace create KV        # put the id in wrangler.toml
npx wrangler secret put TELEGRAM_TOKEN     # token from @BotFather
npx wrangler secret put TG_SECRET          # any long random string
npx wrangler deploy
# then open https://<worker-url>/setup?k=<TG_SECRET> once, and send /start to your bot
```
