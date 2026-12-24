# Niyam Algo Trading Bot (Node.js)

A lightweight, **zero-dependency Node.js** (built-in modules + native `fetch`) algorithmic futures trading bot for **Niyam Exchange**, featuring an autonomous **LONG vs. SHORT** direction selector, leverage management, risk guards, and a local mock exchange server.

---

## What This Project Does

The bot automates perpetual futures trading on Niyam Exchange (e.g., `HYPEINR`, `BTCINR` at up to `50x` isolated leverage) in a scheduled loop:

1. **Autonomous Direction Selection (`src/strategy.js`)**
   - Polls live market prices (`data.c`, `data.h`, `data.l`) into a rolling tick buffer.
   - Scores **LONG** vs. **SHORT** on a 5-point scale using:
     - **EMA Trend & Dead-Zone (`2 pts`):** `EMA_9` vs. `EMA_21` spread (`±0.15%` anti-chop dead-zone).
     - **RSI-14 Momentum (`1 pt` + exhaustion block):** `45–68` for LONG, `32–55` for SHORT; blocks entries when overbought (`> 68`) or oversold (`< 32`).
     - **24h Range Guard (`1 pt` + resistance/support block):** Keeps entries within `[0.15, 0.85]` of the 24h range.
     - **Funding Rate Bias (`1 pt`):** Confirms setups when funding is neutral or favorable (`±0.02%`).
   - Enters only when one side scores `≥ 4/5` and the opposite side scores `≤ 1/5` (otherwise stays `HOLD`).
2. **Pre-Entry Risk Guards & Order Placement (`src/bot.js`, `src/client.js`)**
   - Enforces a **Single Position Rule** (no duplicate positions on the same symbol), **Post-Close Cooldown** (`30s` default), and **Consecutive Loss Circuit Breaker** (`3` losses default).
   - Updates contract leverage (`POST /v1/exchange/update/preference`) and submits HMAC-SHA256 signed market entry orders (`POST /v1/order/place-order`).
3. **Live Profit / Loss & Fee Tracking**
   - Fetches open positions (`GET /v1/positions/OPEN`), live mark price (`GET /v1/market/ticker24Hr/{symbol}`), and position-specific fills (`GET /v1/user-data/trade-history`).
   - Computes unrealized PnL using base asset `quantity` and compares it against `2 × fees_paid` (covering both entry and estimated exit taker fees).
4. **Automated Position Exit & Dry-Run Protection**
   - **Dry-Run Mode (`DRY_RUN=true`):** Strictly read-only — blocks both live entry orders/leverage updates and position closes, logging `[DRY RUN] Would place` / `[DRY RUN] Would close` without mutating exchange state.
   - **Live Mode (`--live` or `DRY_RUN=false`):** Submits signed entry orders (when `--place-new-order` / `PLACE_NEW_ORDER=true`) and `reduceOnly` `MARKET` close orders on the opposite side (`BUY` to close `SHORT`, `SELL` to close `LONG`) once profit exceeds `2× fees` (or also on stop-loss when `--close-on-loss` / `CLOSE_ON_LOSS=true` is enabled).

> For pure mathematical formulas and exact API flows, see [logic.md](logic.md).

---

## Project Structure

| Path | Description |
|---|---|
| `package.json` | ESM package manifest, CLI bin (`niyam-bot`), and npm scripts (zero runtime deps) |
| `src/config.js` | Loads `.env` and environment variables into `BotConfig` |
| `src/client.js` | `NiyamClient` — native `fetch` REST API wrapper and `node:crypto` HMAC-SHA256 signing |
| `src/strategy.js` | `DirectionSelector` — EMA, RSI-14, 24h range, and funding-rate scoring |
| `src/bot.js` | `TradingBot` — cycle orchestration, risk guards, PnL/fee checks, exits |
| `src/logger.js` | Lightweight leveled logger (`DEBUG`, `INFO`, `WARNING`, `ERROR`) |
| `src/main.js` | CLI entrypoint, scheduler loop, graceful `SIGINT`/`SIGTERM` handling |
| `src/index.js` | Public ES module exports |
| `src/mockServer.js` | Local mock exchange server (verifies HMAC-SHA256 signatures offline) |
| `tests/bot.test.js` | Unit + end-to-end HTTP tests for client signing and trading workflow |
| `tests/strategy.test.js` | Unit tests for `DirectionSelector` and risk guards |
| `tests/security.test.js` | Security & trading-safety regression tests (dry-run, fail-closed checks, validation, mock server) |
| `logic.md` | Pure mathematical logic and API endpoint flow |
| `example.env` | Configuration template (copy to `.env`) |

---

## Environment Configuration (`.env`)

Copy `example.env` to `.env` and fill in your credentials and strategy settings. **Never commit `.env` to Git** (it is already listed in `.gitignore`).

### Complete `.env` Reference

| Variable | Example / Default | Required | Description |
|---|---|---|---|
| `NIYAM_API_KEY` | `your_api_key_here` | **Yes** | Your Niyam Exchange API key sent in the `api-key` header |
| `NIYAM_API_SECRET` | `your_api_secret_here` | **Yes** | Secret key used to compute HMAC-SHA256 `signature` headers |
| `NIYAM_FAPI_BASE_URL` | `https://api.niyam.exchange` | No | Base URL for authenticated futures endpoints *(see note below)* |
| `NIYAM_API_BASE_URL` | `https://api.niyam.exchange` | No | Base URL for public market data endpoints |
| `SYMBOL` | `HYPEINR` | No | Contract pair to trade/monitor (leave blank to monitor all symbols) |
| `DRY_RUN` | `true` | No | When `true`, blocks all live order placements, leverage changes, and closes (read-only simulation) |
| `CLOSE_ON_LOSS` | `false` | No | When `true`, also closes on stop-loss when `\|PnL\| > 2 × fees` |
| `PLACE_NEW_ORDER` | `false` | No | When `true`, allows opening a new position when flat |
| `STRATEGY_MODE` | `AUTO` | No | `AUTO` uses `DirectionSelector`; `FIXED` uses `SIDE` directly |
| `SIDE` | `BUY` | No | Fixed entry direction (`BUY` or `SELL`) used when `STRATEGY_MODE=FIXED` |
| `QUANTITY` | `0.1` | No | Order size in **base asset** units (must meet min qty, precision, and `<= MAX_ORDER_QUANTITY`) |
| `MAX_ORDER_QUANTITY` | `100` | No | Hard safety ceiling on base-asset order `QUANTITY` |
| `MAX_NOTIONAL` | `100000` | No | Hard safety ceiling on estimated order notional value (e.g., INR) |
| `MAX_LEVERAGE` | `100` | No | Hard safety ceiling on contract `LEVERAGE` |
| `MIN_TAKER_FEE_RATE` | `0.0005` | No | Conservative fallback taker fee rate if trade history misses entry fills |
| `ORDER_TYPE` | `MARKET` | No | Entry order type (`MARKET` or `LIMIT`) |
| `MARGIN_ASSET` | `INR` | No | Margin/settlement asset (`INR` or `USDT`) |
| `LEVERAGE` | `50` | No | Contract leverage sent via `POST /v1/exchange/update/preference` |
| `MARGIN_MODE` | *(blank)* | No | Optional (`ISOLATED`/`CROSS`); leave blank on isolated-only accounts |
| `EMA_FAST_PERIOD` | `9` | No | Fast EMA period for `DirectionSelector` |
| `EMA_SLOW_PERIOD` | `21` | No | Slow EMA period & minimum warm-up tick count |
| `RSI_PERIOD` | `14` | No | Lookback period for RSI momentum calculation |
| `EMA_DEADZONE_PCT` | `0.15` | No | Minimum EMA spread (`%`) required to exit the chop dead-zone |
| `COOLDOWN_SECONDS` | `30` | No | Wait time (seconds) after closing a trade before opening another |
| `MAX_CONSECUTIVE_LOSSES` | `3` | No | Circuit breaker: halts new entries after this many losing closes |
| `STATE_FILE` | `.niyam-bot-state.json` | No | Local `0600` JSON file persisting cooldown and consecutive-loss state across restarts |
| `INTERVAL_MINUTES` | `1` | No | Polling interval in minutes (overridable via `--interval-seconds`) |
| `LOG_LEVEL` | `INFO` | No | Log verbosity (`DEBUG`, `INFO`, `WARNING`, `ERROR`) |

---

## How to Get `.env` Details from Niyam Docs (`https://docs.niyam.exchange/`)

Use the official **Niyam API Reference Documentation** at **https://docs.niyam.exchange/** alongside your Niyam Exchange account to configure every required value:

### 1. API Key & Secret (`NIYAM_API_KEY`, `NIYAM_API_SECRET`)
- Reference: [Getting Started with Niyam APIs](https://docs.niyam.exchange/#getting-started-with-niyam-apis) & [Authenticated APIs](https://docs.niyam.exchange/#authenticated-apis)
- Log in to your **Niyam Exchange** account dashboard and open **API Management** to create a new API key.
- Enable **Trade / Futures permissions** (required for `/v1/order/place-order`, `/v1/exchange/update/preference`, `/v1/exchange/update/leverage`, etc.).
- Copy both the **API Key** (`NIYAM_API_KEY`) and **API Secret** (`NIYAM_API_SECRET`) immediately — per the docs, **the secret is shown only once during creation**.

### 2. IP Whitelisting (Required to Avoid `HTTP 403 / Error 4009`)
- Niyam blocks authenticated requests from non-whitelisted IPs with:
  `{"error":"4009","message":"Access denied","details":"IP address not whitelisted: <your-ip>"}`
- Check your outbound public IP(s) from your terminal:
  ```bash
  curl -s4 https://api.ipify.org
  ```
- Add your public IPv4 address(es) to your API key's **IP Whitelist** inside your Niyam dashboard.

### 3. Base URLs (`NIYAM_FAPI_BASE_URL`, `NIYAM_API_BASE_URL`)
- Reference: [Public APIs & Base URLs](https://docs.niyam.exchange/#public-apis)
- Both `NIYAM_FAPI_BASE_URL` and `NIYAM_API_BASE_URL` default to **`https://api.niyam.exchange`**.

### 4. Valid `SYMBOL`, `QUANTITY`, Precision, `MARGIN_ASSET`, and Max `LEVERAGE`
- Reference: [Exchange Info](https://docs.niyam.exchange/#exchange), [Place an Order](https://docs.niyam.exchange/#place-order), and [Update Preference / Leverage](https://docs.niyam.exchange/#exchange-update-preference)
- Query the public `exchangeInfo` endpoint to inspect every contract's exact symbol name, minimum/maximum quantity, decimal precision, margin asset, and fees:
  ```bash
  curl -s https://api.niyam.exchange/v1/exchange/exchangeInfo
  ```
- Common validation errors documented under [Error Codes](https://docs.niyam.exchange/#error-codes):
  - `3006` (*Quantity precision*): Your `QUANTITY` has too many decimal places for that contract (e.g., `HYPEINR` allows fewer than 3 decimals, min `0.1`).
  - `3010` (*Order quantity out of range*): `QUANTITY` is below `minQty` or above `maxQty`.
  - `3018` (*Insufficient margin*): Top up your Futures Wallet (`GET /v1/wallet/futures-wallet/details`) or reduce `QUANTITY`.
  - `2314` (*Cross margin is not enabled*): Keep `MARGIN_MODE=` blank in `.env` so the account uses its default Isolated Margin mode.

### 5. Request Signing & Rate Limits
- Reference: [getRequest / postRequest Signing](https://docs.niyam.exchange/#get-request) & [API Rate Limits](https://docs.niyam.exchange/#rate-limits)
- `NiyamClient` handles HMAC-SHA256 signing automatically using Node's built-in `node:crypto`:
  - **GET requests:** signs the query string (including `timestamp` in epoch milliseconds).
  - **POST requests:** signs the compact JSON body (`JSON.stringify(...)`) including `timestamp`.
- Keep polling intervals reasonable (e.g., `--interval-seconds 5` or `INTERVAL_MINUTES=1`) to stay safely within Niyam's rate limits.

---

## Setup & Running Locally

Requires **Node.js 20+** (zero third-party dependencies — no `npm install` required).

```bash
# 1. Create your .env from the template and lock down permissions
cp example.env .env && chmod 600 .env
# Edit .env with your NIYAM_API_KEY, NIYAM_API_SECRET, SYMBOL, and QUANTITY

# 2. Run the unit, end-to-end, and security test suite (41 tests via built-in node:test)
npm test

# 3. Run one safe dry-run cycle (reads positions, PnL, and fees; places no orders)
npm run once
# or: node src/main.js --once

# 4. Place a live fixed-side order using SIDE/QUANTITY/LEVERAGE from .env
node src/main.js --once --live --place-new-order --strategy-mode FIXED

# 5. Monitor every 5s and auto-close live when Profit > 2x Fees (or Loss > 2x Fees with --close-on-loss)
node src/main.js --live --close-on-loss --interval-seconds 5 --exit-on-close

# 6. Run fully autonomous direction selection + live execution loop
node src/main.js --live --place-new-order --strategy-mode AUTO --close-on-loss --interval-seconds 5
```

### Testing Offline With the Local Mock Server

Test the full HTTP + HMAC-SHA256 signing flow without touching live funds or loading live `.env` credentials:

```bash
# Terminal 1: start local mock exchange server (uses isolated mock-api-key / mock-api-secret by default)
npm run mock-server -- --port 8787

# Terminal 2: run bot against local mock server
NIYAM_API_KEY=mock-api-key NIYAM_API_SECRET=mock-api-secret \
  NIYAM_FAPI_BASE_URL=http://127.0.0.1:8787 NIYAM_API_BASE_URL=http://127.0.0.1:8787 \
  node src/main.js --once --symbol BTCINR
```
