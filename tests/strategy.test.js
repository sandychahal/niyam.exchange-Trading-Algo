/** Unit tests for DirectionSelector and TradingBot autonomous strategy integration. */

import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import { TradingBot } from "../src/bot.js";
import { MarketSnapshot } from "../src/client.js";
import { BotConfig } from "../src/config.js";
import { DirectionSelector, computeEma, computeRsi } from "../src/strategy.js";

const silentLogger = {
  debug() {},
  info() {},
  warning() {},
  error() {},
};

/** 26-tick uptrend with EMA9 > EMA21 (> +0.15%) and RSI ~ 59. */
function uptrendPrices(base = 6000.0) {
  const prices = Array(12).fill(base);
  for (let i = 0; i < 7; i += 1) {
    prices.push(prices[prices.length - 1] + 18.0);
    prices.push(prices[prices.length - 1] - 12.5);
  }
  return prices;
}

/** 26-tick downtrend with EMA9 < EMA21 (< -0.15%) and RSI ~ 41. */
function downtrendPrices(base = 6100.0) {
  const prices = Array(12).fill(base);
  for (let i = 0; i < 7; i += 1) {
    prices.push(prices[prices.length - 1] - 18.0);
    prices.push(prices[prices.length - 1] + 12.5);
  }
  return prices;
}

function makeConfig(overrides = {}) {
  return new BotConfig({
    apiKey: "test-key",
    apiSecret: "test-secret",
    symbol: "HYPEINR",
    dryRun: false,
    closeOnLoss: true,
    placeNewOrder: true,
    side: "SELL",
    quantity: 0.1,
    orderType: "MARKET",
    marginAsset: "INR",
    strategyMode: "AUTO",
    cooldownSeconds: 30.0,
    maxConsecutiveLosses: 3,
    ...overrides,
  });
}

function assertClose(actual, expected, tolerance = 1e-6) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `Expected ${actual} to be within ${tolerance} of ${expected}`
  );
}

describe("TestDirectionSelector", () => {
  it("warmup returns HOLD below 21 ticks", () => {
    const selector = new DirectionSelector();
    for (let idx = 0; idx < 20; idx += 1) {
      selector.updatePrice(6000.0 + idx);
    }
    const signal = selector.evaluate({ high24h: 6200.0, low24h: 5800.0 });
    assert.equal(signal.side, "HOLD");
    assert.equal(signal.longScore, 0);
    assert.equal(signal.shortScore, 0);
    assert.equal(signal.emaFast, null);
    assert.equal(signal.emaSlow, null);
    assert.equal(signal.rsi, null);
    assert.match(signal.reason, /Warm-up/);
  });

  it("ignores non-positive prices", () => {
    const selector = new DirectionSelector();
    selector.updatePrice(0.0);
    selector.updatePrice(-5.0);
    assert.equal(selector.length, 0);
  });

  it("steady uptrend returns BUY", () => {
    const selector = new DirectionSelector();
    const prices = uptrendPrices();
    for (const p of prices) {
      selector.updatePrice(p);
    }

    const last = prices[prices.length - 1];
    const signal = selector.evaluate({
      high24h: last + 150.0,
      low24h: last - 150.0,
      fundingRate: 0.0,
    });
    assert.equal(signal.side, "BUY");
    assert.ok(signal.longScore >= 4);
    assert.ok(signal.shortScore <= 1);
    assert.ok(signal.emaFast > signal.emaSlow);
    assert.ok(signal.rsi >= 45.0 && signal.rsi <= 68.0);
  });

  it("steady downtrend returns SELL", () => {
    const selector = new DirectionSelector();
    const prices = downtrendPrices();
    for (const p of prices) {
      selector.updatePrice(p);
    }

    const last = prices[prices.length - 1];
    const signal = selector.evaluate({
      high24h: last + 150.0,
      low24h: last - 150.0,
      fundingRate: 0.0,
    });
    assert.equal(signal.side, "SELL");
    assert.ok(signal.shortScore >= 4);
    assert.ok(signal.longScore <= 1);
    assert.ok(signal.emaFast < signal.emaSlow);
    assert.ok(signal.rsi >= 32.0 && signal.rsi <= 55.0);
  });

  it("flat or oscillating within deadzone returns HOLD", () => {
    const selector = new DirectionSelector();
    const pattern = [6000.0, 6001.5, 5999.0, 6000.5];
    for (let idx = 0; idx < 28; idx += 1) {
      selector.updatePrice(pattern[idx % pattern.length]);
    }

    const signal = selector.evaluate({ high24h: 6200.0, low24h: 5800.0 });
    assert.equal(signal.side, "HOLD");
    assert.match(signal.reason, /Dead-zone/);
  });

  it("overbought uptrend RSI blocks BUY", () => {
    const selector = new DirectionSelector();
    const prices = Array.from({ length: 25 }, (_, i) => 6000.0 + i * 10.0);
    for (const p of prices) {
      selector.updatePrice(p);
    }

    const last = prices[prices.length - 1];
    const signal = selector.evaluate({ high24h: last + 200.0, low24h: last - 200.0 });
    assert.equal(signal.side, "HOLD");
    assert.ok(signal.rsi > 70.0);
    assert.match(signal.reason, /overbought/);
  });

  it("near 24h high blocks BUY", () => {
    const selector = new DirectionSelector();
    const prices = uptrendPrices();
    for (const p of prices) {
      selector.updatePrice(p);
    }

    const last = prices[prices.length - 1];
    // range_pos = (last - (last - 95)) / 100 = 0.95 (> 0.85)
    const signal = selector.evaluate({ high24h: last + 5.0, low24h: last - 95.0 });
    assert.equal(signal.side, "HOLD");
    assert.match(signal.reason, /24h high/);
  });

  it("oversold downtrend and 24h low block SELL", () => {
    // Oversold RSI < 32
    const selRsi = new DirectionSelector();
    for (let i = 0; i < 25; i += 1) {
      selRsi.updatePrice(6200.0 - i * 10.0);
    }
    const sigRsi = selRsi.evaluate({ high24h: 6400.0, low24h: 5600.0 });
    assert.equal(sigRsi.side, "HOLD");
    assert.ok(sigRsi.rsi < 32.0);

    // Near 24h low (range_pos = 0.05 < 0.15)
    const selLow = new DirectionSelector();
    const prices = downtrendPrices();
    for (const p of prices) {
      selLow.updatePrice(p);
    }
    const last = prices[prices.length - 1];
    const sigLow = selLow.evaluate({ high24h: last + 95.0, low24h: last - 5.0 });
    assert.equal(sigLow.side, "HOLD");
    assert.match(sigLow.reason, /24h low/);
  });

  it("indicator helpers", () => {
    assertClose(computeEma([10.0, 10.0, 10.0, 10.0], 3), 10.0);
    assertClose(
      computeRsi(Array.from({ length: 15 }, (_, i) => 100.0 + i), 14),
      100.0
    );
    assertClose(computeRsi(Array(15).fill(100.0), 14), 50.0);
  });
});

describe("TestBotStrategyAndRiskGuards", () => {
  function makeMockClient(overrides = {}) {
    return {
      getMarketSnapshot: mock.fn(async () => new MarketSnapshot()),
      getOpenPositions: mock.fn(async () => []),
      getMarkPrice: mock.fn(async () => null),
      getTradeHistory: mock.fn(async () => []),
      placeOrder: mock.fn(async () => ({})),
      updatePreference: mock.fn(async () => ({})),
      closePosition: mock.fn(async () => ({})),
      ...overrides,
    };
  }

  it("AUTO mode places BUY on strong uptrend signal", async () => {
    const prices = uptrendPrices();
    const last = prices[prices.length - 1];

    const selector = new DirectionSelector();
    for (const p of prices.slice(0, -1)) {
      selector.updatePrice(p);
    }

    const client = makeMockClient({
      getMarketSnapshot: mock.fn(
        async () =>
          new MarketSnapshot({
            markPrice: last,
            high24h: last + 150.0,
            low24h: last - 150.0,
            fundingRate: 0.0,
          })
      ),
      placeOrder: mock.fn(async () => ({ id: 101, side: "BUY" })),
    });

    const bot = new TradingBot(makeConfig({ strategyMode: "AUTO" }), {
      client,
      selector,
      logger: silentLogger,
    });
    const result = await bot.runCycle();

    assert.ok(result.signal !== null);
    assert.equal(result.signal.side, "BUY");
    assert.equal(client.placeOrder.mock.callCount(), 1);
    assert.deepEqual(client.placeOrder.mock.calls[0].arguments[0], {
      symbol: "HYPEINR",
      side: "BUY",
      quantity: 0.1,
      orderType: "MARKET",
      marginAsset: "INR",
    });
  });

  it("single position rule blocks second entry", async () => {
    const prices = uptrendPrices();
    const last = prices[prices.length - 1];
    const selector = new DirectionSelector();
    for (const p of prices) {
      selector.updatePrice(p);
    }

    const client = makeMockClient({
      getMarketSnapshot: mock.fn(
        async () =>
          new MarketSnapshot({ markPrice: last, high24h: last + 150.0, low24h: last - 150.0 })
      ),
      getOpenPositions: mock.fn(async () => [
        {
          positionId: "existing-1",
          contractPair: "HYPEINR",
          positionType: "LONG",
          quantity: 0.1,
          entryPrice: last,
        },
      ]),
      getMarkPrice: mock.fn(async () => last),
      getTradeHistory: mock.fn(async () => [{ positionId: "existing-1", fee: 0.35 }]),
    });

    const bot = new TradingBot(makeConfig({ strategyMode: "AUTO" }), {
      client,
      selector,
      logger: silentLogger,
    });
    await bot.runCycle();

    assert.equal(client.placeOrder.mock.callCount(), 0);
  });

  it("cooldown blocks reentry until elapsed", async () => {
    let now = 1000.0;
    const prices = uptrendPrices();
    const last = prices[prices.length - 1];
    const selector = new DirectionSelector();
    for (const p of prices) {
      selector.updatePrice(p);
    }

    const client = makeMockClient({
      getMarketSnapshot: mock.fn(
        async () =>
          new MarketSnapshot({ markPrice: last, high24h: last + 150.0, low24h: last - 150.0 })
      ),
      placeOrder: mock.fn(async () => ({ id: 202 })),
    });

    const bot = new TradingBot(makeConfig({ strategyMode: "AUTO", cooldownSeconds: 30.0 }), {
      client,
      selector,
      clock: () => now,
      logger: silentLogger,
    });
    bot.lastCloseTs = 990.0; // only 10s elapsed < 30s

    await bot.runCycle();
    assert.equal(client.placeOrder.mock.callCount(), 0);

    // Advance clock past cooldown
    now = 1025.0; // 35s elapsed >= 30s
    await bot.runCycle();
    assert.equal(client.placeOrder.mock.callCount(), 1);
  });

  it("consecutive loss circuit breaker halts entries", async () => {
    const prices = uptrendPrices();
    const last = prices[prices.length - 1];
    const selector = new DirectionSelector();
    for (const p of prices) {
      selector.updatePrice(p);
    }

    const client = makeMockClient({
      getMarketSnapshot: mock.fn(
        async () =>
          new MarketSnapshot({ markPrice: last, high24h: last + 150.0, low24h: last - 150.0 })
      ),
    });

    const bot = new TradingBot(makeConfig({ strategyMode: "AUTO", maxConsecutiveLosses: 3 }), {
      client,
      selector,
      clock: () => 1000.0,
      logger: silentLogger,
    });
    bot.consecutiveLosses = 3;

    await bot.runCycle();
    assert.equal(client.placeOrder.mock.callCount(), 0);
  });

  it("close updates cooldown and consecutive losses", async () => {
    let now = 500.0;
    let markPrice = 6010.0;
    const client = makeMockClient({
      closePosition: mock.fn(async () => ({ id: 999 })),
      getTradeHistory: mock.fn(async () => [{ positionId: "p1", fee: 0.35 }]),
      getMarkPrice: mock.fn(async () => markPrice),
    });

    const bot = new TradingBot(makeConfig({ dryRun: false, closeOnLoss: true }), {
      client,
      clock: () => now,
      logger: silentLogger,
    });
    const pos = {
      positionId: "p1",
      contractPair: "HYPEINR",
      positionType: "SHORT",
      quantity: 0.1,
      entryPrice: 6000.0,
    };

    // Losing stop-loss close -> consecutiveLosses increments
    markPrice = 6010.0; // pnl = -1.00
    await bot.evaluatePosition(pos);
    assert.equal(bot.consecutiveLosses, 1);
    assert.equal(bot.lastCloseTs, 500.0);

    // Winning take-profit close -> consecutiveLosses resets to 0
    now = 600.0;
    markPrice = 5985.0; // pnl = +1.50 > 0.70
    await bot.evaluatePosition(pos);
    assert.equal(bot.consecutiveLosses, 0);
    assert.equal(bot.lastCloseTs, 600.0);
  });
});
