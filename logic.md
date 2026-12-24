# Niyam Algo Trading Bot — Flow & Mathematical Logic

This document explains the complete end-to-end decision flow of the Niyam Algo Trading Bot using pure mathematical rules and Niyam Exchange API endpoints (no source code).

---

## End-to-End Flow Overview

1. **Long vs. Short** — Measure trend, momentum, 24h price position, and funding rate to decide **LONG**, **SHORT**, or **HOLD**.
2. **Place Order** — Verify risk guards, set contract leverage, and submit a signed market entry order.
3. **Track Profit / Loss** — Poll live mark price, compute unrealized PnL, sum position fees, and compare against the $2\times$ fee hurdle.
4. **Close Order** — Trigger take-profit (or stop-loss), submit a reduce-only market exit order, and update cooldown and loss counters.

---

## Step 1: Long vs. Short (Direction Selection)

### APIs Used
- **Live 24h Ticker (Mark Price, 24h High, 24h Low):**  
  `GET` https://api.niyam.exchange/v1/market/ticker24Hr/{symbol} *(Public, unsigned)*
- **Historical Candles (Optional instant warm-up):**  
  `POST` https://api.niyam.exchange/v1/market/klines *(Public, unsigned)*

### Mathematical Logic

Let $P_1, P_2, \dots, P_t$ be the rolling sequence of valid positive prices ($P_i > 0$), $H_{24}$ the 24-hour high, $L_{24}$ the 24-hour low, and $f$ the perpetual funding rate (default $f = 0$).

#### 1. Warm-Up Guard
- Require at least $21$ price samples ($t \ge 21$).
- If $t < 21$, immediately return **HOLD** (scores $S_{\text{long}} = 0$, $S_{\text{short}} = 0$).

#### 2. Factor A — EMA Trend & Dead-Zone Filter (Weight: $2$ Points)
Compute the fast Exponential Moving Average ($\text{EMA}_9$, $n = 9$) and slow Exponential Moving Average ($\text{EMA}_{21}$, $n = 21$):

$$\text{EMA}_n(n) = \frac{1}{n}\sum_{i=1}^{n} P_i$$

$$\text{EMA}_n(i) = \big(P_i - \text{EMA}_n(i-1)\big) \cdot \frac{2}{n + 1} + \text{EMA}_n(i-1) \quad \text{for } i > n$$

Compute the percentage spread between fast and slow EMAs:

$$\text{spread\_pct} = \frac{\text{EMA}_9 - \text{EMA}_{21}}{\text{EMA}_{21}} \times 100$$

| Condition | Points Awarded | Interpretation |
|---|---|---|
| $\text{spread\_pct} > +0.15\%$ **and** $P_t > \text{EMA}_{21}$ | $+2$ **LONG** | Confirmed bullish trend |
| $\text{spread\_pct} < -0.15\%$ **and** $P_t < \text{EMA}_{21}$ | $+2$ **SHORT** | Confirmed bearish trend |
| $-0.15\% \le \text{spread\_pct} \le +0.15\%$ | $0$ **(Dead-Zone)** | Sideways chop; too narrow to clear round-trip fees |

#### 3. Factor B — RSI-14 Momentum Window (Weight: $1$ Point + Exhaustion Block)
Over the most recent $14$ price changes $\Delta_i = P_i - P_{i-1}$:

$$\text{AvgGain}_{14} = \frac{1}{14}\sum_{i=t-13}^{t} \max(\Delta_i, 0), \qquad \text{AvgLoss}_{14} = \frac{1}{14}\sum_{i=t-13}^{t} \max(-\Delta_i, 0)$$

$$\text{RS} = \frac{\text{AvgGain}_{14}}{\text{AvgLoss}_{14}}, \qquad \text{RSI}_{14} = 100 - \frac{100}{1 + \text{RS}}$$

*(Boundary cases: if $\text{AvgLoss}_{14} = 0$ and $\text{AvgGain}_{14} > 0$, $\text{RSI}_{14} = 100$; if both are $0$, $\text{RSI}_{14} = 50$.)*

| Condition | Points / Guard | Interpretation |
|---|---|---|
| $45.0 \le \text{RSI}_{14} \le 68.0$ | $+1$ **LONG** | Healthy upward momentum |
| $32.0 \le \text{RSI}_{14} \le 55.0$ | $+1$ **SHORT** | Healthy downward momentum |
| $\text{RSI}_{14} > 68.0$ | **Block LONG** | Overbought exhaustion; avoid buying tops |
| $\text{RSI}_{14} < 32.0$ | **Block SHORT** | Oversold exhaustion; avoid shorting bottoms |

#### 4. Factor C1 — 24-Hour Range Guard (Weight: $1$ Point + Support/Resistance Block)
Normalize the current price within its 24-hour range:

$$R = \frac{P_t - L_{24}}{H_{24} - L_{24}} \in [0, 1]$$

*(If $H_{24} \le L_{24}$ or unavailable, default $R = 0.50$.)*

| Condition | Points / Guard | Interpretation |
|---|---|---|
| $0.15 \le R \le 0.85$ | $+1$ to active trend side | Safe mid-range room to move |
| $R > 0.85$ | **Block LONG** | Too close to 24-hour resistance |
| $R < 0.15$ | **Block SHORT** | Too close to 24-hour support |

#### 5. Factor C2 — Perpetual Funding Rate Bias (Weight: $1$ Point)

| Condition | Points Awarded | Interpretation |
|---|---|---|
| $f < -0.0002$ ($< -0.02\%$) | $+1$ **LONG** | Shorts paying longs |
| $f > +0.0002$ ($> +0.02\%$) | $+1$ **SHORT** | Longs paying shorts |
| $-0.0002 \le f \le +0.0002$ | $+1$ to active trend side | Neutral / unavailable funding |

#### 6. Final Direction Decision Matrix (Max Score = $5$ per Side)

| Decision | Condition |
|---|---|
| **LONG (BUY)** | $S_{\text{long}} \ge 4$ **and** $S_{\text{short}} \le 1$ **and** LONG is not blocked |
| **SHORT (SELL)** | $S_{\text{short}} \ge 4$ **and** $S_{\text{long}} \le 1$ **and** SHORT is not blocked |
| **HOLD** | All other cases (no clear edge, conflict, dead-zone, or blocked) |

---

## Step 2: Place Order

### APIs Used
- **Verify Flat Position (Single Position Rule):**  
  `GET` https://api.niyam.exchange/v1/positions/OPEN?timestamp={epoch_ms} *(Signed)*
- **Set Contract Leverage:**  
  `POST` https://api.niyam.exchange/v1/exchange/update/preference *(Signed)*
- **Place Market Entry Order:**  
  `POST` https://api.niyam.exchange/v1/order/place-order *(Signed)*

### Pre-Entry Risk Guards & Sizing Math

An entry order is submitted **only** if all three risk guards pass:

1. **Single Position Rule:**
   $$N_{\text{open}}(\text{symbol}) = 0$$
2. **Post-Close Cooldown Guard:**
   $$t_{\text{now}} - t_{\text{last\_close}} \ge T_{\text{cooldown}} \qquad (\text{default } T_{\text{cooldown}} = 30\text{ s})$$
3. **Consecutive Loss Circuit Breaker:**
   $$L_{\text{consecutive}} < L_{\max} \qquad (\text{default } L_{\max} = 3)$$

### Margin & Authentication Math

- **Order Notional Value (INR):**
  $$\text{Notional} = P_{\text{entry}} \times Q$$
- **Required Initial Margin (Isolated):**
  $$\text{Margin}_{\text{required}} \approx \frac{\text{Notional}}{\text{Leverage}} + (\text{Notional} \times r_{\text{taker}})$$
  Execution requires $\text{Available Balance} \ge \text{Margin}_{\text{required}}$, and $Q$ must satisfy the contract's minimum quantity and decimal precision rules.
- **Request Signature:**
  $$\text{signature} = \text{HMAC-SHA256}(\text{secret},\ \text{payload})$$
  where $\text{payload}$ is the raw query string for `GET` requests or the compact JSON body (no extra whitespace) for `POST` requests, sent alongside the `api-key` header from a whitelisted IP address.

---

## Step 3: Track Profit / Loss

### APIs Used
- **Fetch Open Positions:**  
  `GET` https://api.niyam.exchange/v1/positions/OPEN?timestamp={epoch_ms} *(Signed)*
- **Fetch Current Mark / Last Price:**  
  `GET` https://api.niyam.exchange/v1/market/ticker24Hr/{symbol} *(Public)*
- **Fetch Trade History (Entry Fees):**  
  `GET` https://api.niyam.exchange/v1/user-data/trade-history?sortOrder=desc&pageSize=100&symbol={symbol}&timestamp={epoch_ms} *(Signed)*

### PnL & Fee Threshold Math

For each open position with base quantity $Q$, entry price $P_{\text{entry}}$, isolated margin $M$, and current market price $P_{\text{mark}}$:

1. **Direction Multiplier:**
   $$d = \begin{cases} +1 & \text{if position is LONG} \\ -1 & \text{if position is SHORT} \end{cases}$$

2. **Gross Unrealized Profit / Loss (INR):**
   $$\text{PnL}_{\text{unrealized}} = d \times (P_{\text{mark}} - P_{\text{entry}}) \times Q$$
   *(If $P_{\text{mark}}$, $P_{\text{entry}}$, or base quantity $Q$ is unavailable/invalid, fail closed and return `HOLD` without triggering a close.)*

3. **Return on Equity (ROE %):**
   $$\text{ROE\%} = \frac{\text{PnL}_{\text{unrealized}}}{M} \times 100$$

4. **Fees Paid So Far (Filtered to Current Position ID):**
   $$F_{\text{paid}} = \sum_{k \in \text{fills for positionId}} |f_k|$$

5. **Round-Trip Fee Hurdle ($2\times$ Fees):**
   $$F_{\text{threshold}} = 2 \times F_{\text{paid}}$$
   *(Multiplying by $2$ accounts for both the entry taker fee already paid and the estimated closing taker fee.)*

6. **Estimated Net Profit / Loss (If Closed Now):**
   $$\text{PnL}_{\text{net, est}} = \text{PnL}_{\text{unrealized}} - F_{\text{threshold}}$$

---

## Step 4: Close Order

### APIs Used
- **Submit Reduce-Only Market Close Order:**  
  `POST` https://api.niyam.exchange/v1/order/place-order *(Signed)*
- **Confirm Zero Remaining Open Positions:**  
  `GET` https://api.niyam.exchange/v1/positions/OPEN?timestamp={epoch_ms} *(Signed)*
- **Verify Settled Realized Profit & Exit Fee:**  
  `GET` https://api.niyam.exchange/v1/user-data/trade-history?sortOrder=desc&pageSize=100&symbol={symbol}&timestamp={epoch_ms} *(Signed)*

### Exit Decision & Post-Close Math

1. **Close Trigger Condition:**
   - **Take-Profit Only Mode (default):**
     $$\text{Close if } \quad \text{PnL}_{\text{unrealized}} > F_{\text{threshold}}$$
   - **Symmetric Bracket Mode (Take-Profit + Stop-Loss):**
     $$\text{Close if } \quad |\text{PnL}_{\text{unrealized}}| > F_{\text{threshold}}$$
     - Trigger is **TAKE PROFIT** when $\text{PnL}_{\text{unrealized}} > +F_{\text{threshold}}$.
     - Trigger is **STOP LOSS** when $\text{PnL}_{\text{unrealized}} < -F_{\text{threshold}}$.

2. **Dry-Run Gate:**
   - If Dry-Run is enabled, record the exit decision without calling the exchange.
   - If Live mode is enabled, submit a **Market**, **Reduce-Only** close order for the exact base quantity $Q$ on the opposite side:
     - Close **LONG** $\rightarrow$ `SELL` $Q$
     - Close **SHORT** $\rightarrow$ `BUY` $Q$

3. **Settled Final Net Profit / Loss:**
   $$\text{PnL}_{\text{realized}} = d \times (P_{\text{exit}} - P_{\text{entry}}) \times Q$$
   $$\text{PnL}_{\text{net}} = \text{PnL}_{\text{realized}} - (F_{\text{entry}} + F_{\text{exit}})$$

4. **Post-Close State Updates:**
   - Start cooldown timer: $t_{\text{last\_close}} \leftarrow t_{\text{now}}$
   - Update consecutive loss counter:
     $$L_{\text{consecutive}} \leftarrow \begin{cases} 0 & \text{if } \text{PnL}_{\text{unrealized}} > F_{\text{threshold}} \text{ (profitable close)} \\ L_{\text{consecutive}} + 1 & \text{if } \text{PnL}_{\text{unrealized}} \le F_{\text{threshold}} \text{ (losing close)} \end{cases}$$
