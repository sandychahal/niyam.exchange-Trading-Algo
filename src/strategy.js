/** Autonomous LONG vs. SHORT direction selector for Niyam Algo Trading Bot. */

export class TradeSignal {
  constructor({ side, longScore, shortScore, emaFast, emaSlow, rsi, reason }) {
    this.side = side; // "BUY" | "SELL" | "HOLD"
    this.longScore = longScore;
    this.shortScore = shortScore;
    this.emaFast = emaFast;
    this.emaSlow = emaSlow;
    this.rsi = rsi;
    this.reason = reason;
    Object.freeze(this);
  }
}

/** Compute standard Exponential Moving Average seeded with the initial SMA. */
export function computeEma(values, period) {
  if (!Number.isInteger(period) || period <= 0) {
    throw new Error("period must be a positive integer");
  }
  if (values.length < period) {
    throw new Error(`Need at least ${period} values to compute EMA(${period}), got ${values.length}`);
  }

  let sum = 0;
  for (let i = 0; i < period; i += 1) {
    sum += values[i];
  }
  let ema = sum / period;
  const multiplier = 2.0 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    ema = (values[i] - ema) * multiplier + ema;
  }
  return ema;
}

/** Compute RSI over the most recent `period` price deltas. */
export function computeRsi(values, period = 14) {
  if (!Number.isInteger(period) || period <= 0) {
    throw new Error("period must be a positive integer");
  }
  if (values.length < period + 1) {
    throw new Error(
      `Need at least ${period + 1} values to compute RSI(${period}), got ${values.length}`
    );
  }

  const start = values.length - (period + 1);
  let gains = 0.0;
  let losses = 0.0;
  for (let idx = start + 1; idx < values.length; idx += 1) {
    const delta = values[idx] - values[idx - 1];
    if (delta > 0) {
      gains += delta;
    } else if (delta < 0) {
      losses += -delta;
    }
  }

  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0.0) {
    return avgGain === 0.0 ? 50.0 : 100.0;
  }

  const rs = avgGain / avgLoss;
  return 100.0 - 100.0 / (1.0 + rs);
}

function fmtSigned(num, digits) {
  return `${num >= 0 ? "+" : ""}${num.toFixed(digits)}`;
}

/** Multi-factor direction selector (EMA trend + RSI-14 + 24h range + funding bias). */
export class DirectionSelector {
  constructor({
    fastPeriod = 9,
    slowPeriod = 21,
    rsiPeriod = 14,
    deadzonePct = 0.15,
    maxlen = 100,
  } = {}) {
    if (
      !Number.isInteger(fastPeriod) ||
      !Number.isInteger(slowPeriod) ||
      !Number.isInteger(rsiPeriod) ||
      fastPeriod <= 0 ||
      slowPeriod <= 0 ||
      rsiPeriod <= 0
    ) {
      throw new Error("Indicator periods must be positive integers.");
    }
    if (fastPeriod >= slowPeriod) {
      throw new Error("fastPeriod must be smaller than slowPeriod.");
    }
    if (!Number.isFinite(deadzonePct) || deadzonePct < 0) {
      throw new Error("deadzonePct must be a non-negative finite number.");
    }
    if (!Number.isInteger(maxlen) || maxlen <= 0) {
      throw new Error("maxlen must be a positive integer.");
    }

    const minRequired = Math.max(slowPeriod, rsiPeriod + 1);
    this.fastPeriod = fastPeriod;
    this.slowPeriod = slowPeriod;
    this.rsiPeriod = rsiPeriod;
    this.deadzonePct = deadzonePct;
    this._minSamples = minRequired;
    this._maxlen = Math.max(maxlen, minRequired);
    this._prices = [];
  }

  get prices() {
    return [...this._prices];
  }

  get length() {
    return this._prices.length;
  }

  /** Append latest valid mark/last price (> 0) to rolling buffer. */
  updatePrice(price) {
    const value = Number(price);
    if (Number.isFinite(value) && value > 0.0) {
      this._prices.push(value);
      if (this._prices.length > this._maxlen) {
        this._prices.shift();
      }
    }
  }

  /** Compute EMA9, EMA21, RSI14, and 24h range/funding guards to return BUY, SELL, or HOLD. */
  evaluate({ high24h = null, low24h = null, fundingRate = 0.0 } = {}) {
    const prices = [...this._prices];
    if (prices.length < this._minSamples) {
      return new TradeSignal({
        side: "HOLD",
        longScore: 0,
        shortScore: 0,
        emaFast: null,
        emaSlow: null,
        rsi: null,
        reason: `Warm-up: collected ${prices.length}/${this._minSamples} price ticks`,
      });
    }

    const lastPrice = prices[prices.length - 1];
    const emaFast = computeEma(prices, this.fastPeriod);
    const emaSlow = computeEma(prices, this.slowPeriod);
    const rsi = computeRsi(prices, this.rsiPeriod);

    const spreadPct = emaSlow > 0 ? ((emaFast - emaSlow) / emaSlow) * 100.0 : 0.0;

    // Factor A: Trend Direction & Dead-Zone Filter (Weight: 2)
    let longScore = 0;
    let shortScore = 0;
    const bullTrend = spreadPct > this.deadzonePct && lastPrice > emaSlow;
    const bearTrend = spreadPct < -this.deadzonePct && lastPrice < emaSlow;
    if (bullTrend) {
      longScore += 2;
    } else if (bearTrend) {
      shortScore += 2;
    }

    // Factor B: Momentum Window via RSI-14 (Weight: 1) + exhaustion block
    if (rsi >= 45.0 && rsi <= 68.0) {
      longScore += 1;
    }
    if (rsi >= 32.0 && rsi <= 55.0) {
      shortScore += 1;
    }
    const longRsiExhausted = rsi > 68.0;
    const shortRsiExhausted = rsi < 32.0;

    // Factor C1: 24-Hour Range Guard (Weight: 1) + resistance/support block
    let rangePos;
    if (high24h !== null && low24h !== null && high24h > low24h) {
      rangePos = (lastPrice - low24h) / (high24h - low24h);
    } else {
      rangePos = 0.5;
    }

    const rangeOk = rangePos >= 0.15 && rangePos <= 0.85;
    const longRangeBlocked = rangePos > 0.85;
    const shortRangeBlocked = rangePos < 0.15;
    if (rangeOk) {
      if (!bearTrend) {
        longScore += 1;
      }
      if (!bullTrend) {
        shortScore += 1;
      }
    }

    // Factor C2: Perpetual Funding Rate Bias (Weight: 1)
    if (fundingRate < -0.0002) {
      longScore += 1;
    } else if (fundingRate > 0.0002) {
      shortScore += 1;
    } else {
      if (!bearTrend) {
        longScore += 1;
      }
      if (!bullTrend) {
        shortScore += 1;
      }
    }

    // Final Decision Matrix + exhaustion/range guards
    const blockers = [];
    if (longRsiExhausted) {
      blockers.push(`RSI overbought (${rsi.toFixed(1)} > 68.0)`);
    }
    if (shortRsiExhausted) {
      blockers.push(`RSI oversold (${rsi.toFixed(1)} < 32.0)`);
    }
    if (longRangeBlocked) {
      blockers.push(`near 24h high (range_pos=${rangePos.toFixed(2)} > 0.85)`);
    }
    if (shortRangeBlocked) {
      blockers.push(`near 24h low (range_pos=${rangePos.toFixed(2)} < 0.15)`);
    }

    const longBlocked = longRsiExhausted || longRangeBlocked;
    const shortBlocked = shortRsiExhausted || shortRangeBlocked;

    const metrics =
      `spread=${fmtSigned(spreadPct, 3)}% ema${this.fastPeriod}=${emaFast.toFixed(2)} ` +
      `ema${this.slowPeriod}=${emaSlow.toFixed(2)} rsi=${rsi.toFixed(1)} ` +
      `range=${rangePos.toFixed(2)} funding=${fmtSigned(fundingRate, 5)}`;

    if (longScore >= 4 && shortScore <= 1 && !longBlocked) {
      return new TradeSignal({
        side: "BUY",
        longScore,
        shortScore,
        emaFast,
        emaSlow,
        rsi,
        reason: `Strong LONG (${longScore}/5 vs ${shortScore}/5): ${metrics}`,
      });
    }

    if (shortScore >= 4 && longScore <= 1 && !shortBlocked) {
      return new TradeSignal({
        side: "SELL",
        longScore,
        shortScore,
        emaFast,
        emaSlow,
        rsi,
        reason: `Strong SHORT (${shortScore}/5 vs ${longScore}/5): ${metrics}`,
      });
    }

    let reason;
    if (blockers.length > 0 && (longScore >= 4 || shortScore >= 4)) {
      reason = `Blocked (${blockers.join("; ")}): ${metrics}`;
    } else if (!bullTrend && !bearTrend) {
      reason = `Dead-zone / no trend (L=${longScore}, S=${shortScore}): ${metrics}`;
    } else {
      reason = `No clear edge (L=${longScore}, S=${shortScore}): ${metrics}`;
    }

    return new TradeSignal({
      side: "HOLD",
      longScore,
      shortScore,
      emaFast,
      emaSlow,
      rsi,
      reason,
    });
  }
}
