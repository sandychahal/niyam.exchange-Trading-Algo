/** Unit & end-to-end tests for NiyamClient signing and TradingBot workflow. */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it, mock } from "node:test";

import { TradingBot } from "../src/bot.js";
import { MarketSnapshot, NiyamClient } from "../src/client.js";
import { BotConfig } from "../src/config.js";
import { startMockServer } from "../src/mockServer.js";

const silentLogger = {
  debug() {},
  info() {},
  warning() {},
  error() {},
};

function makeConfig(overrides = {}) {
  return new BotConfig({
    apiKey: "test-key",
    apiSecret: "test-secret",
    symbol: "BTCINR",
    dryRun: true,
    placeNewOrder: false,
    side: "BUY",
    quantity: 0.001,
    orderType: "MARKET",
    marginAsset: "INR",
    ...overrides,
  });
}

function assertClose(actual, expected, tolerance = 1e-6) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `Expected ${actual} to be within ${tolerance} of ${expected}`
  );
}

describe("TestNiyamClientSigning", () => {
  it("hmac signature matches sha256 hex", () => {
    const client = new NiyamClient({ apiKey: "k", apiSecret: "secret123" });
    const payload = "timestamp=1700000000000";
    const expected = crypto
      .createHmac("sha256", "secret123")
      .update(payload, "utf8")
      .digest("hex");
    assert.equal(client.sign(payload), expected);
  });

  it("placeOrder uses compact JSON and matching signature", async () => {
    const client = new NiyamClient({ apiKey: "my-key", apiSecret: "my-secret" });
    client._timestampMs = () => "1700000000000";
    const reqMock = mock.method(client, "_requestJson", async () => ({ orderId: "ord-1" }));

    const resp = await client.placeOrder({
      symbol: "BTCINR",
      side: "BUY",
      quantity: 0.001,
      orderType: "MARKET",
    });
    assert.deepEqual(resp, { orderId: "ord-1" });

    assert.equal(reqMock.mock.callCount(), 1);
    const callArg = reqMock.mock.calls[0].arguments[0];
    assert.equal(callArg.method, "POST");
    assert.equal(callArg.url, "https://api.niyam.exchange/v1/order/place-order");

    const expectedBody = {
      placeType: "ORDER_FORM",
      quantity: 0.001,
      side: "BUY",
      symbol: "BTCINR",
      reduceOnly: false,
      marginAsset: "INR",
      type: "MARKET",
      timestamp: "1700000000000",
    };
    const expectedStr = JSON.stringify(expectedBody);
    assert.equal(callArg.body, expectedStr);
    assert.equal(callArg.headers["api-key"], "my-key");
    assert.equal(callArg.headers.signature, client.sign(expectedStr));
  });

  it("closePosition SHORT uses BUY reduceOnly", async () => {
    const client = new NiyamClient({ apiKey: "my-key", apiSecret: "my-secret" });
    client._timestampMs = () => "1700000000000";
    const reqMock = mock.method(client, "_requestJson", async () => ({ orderId: "close-1" }));

    const position = {
      positionId: "pos-99",
      contractPair: "BTCINR",
      positionType: "SHORT",
      quantity: 0.005,
      positionAmount: 25000.0,
      marginAsset: "INR",
    };
    await client.closePosition(position);

    const callArg = reqMock.mock.calls[0].arguments[0];
    const body = JSON.parse(callArg.body);
    assert.equal(body.placeType, "POSITION");
    assert.equal(body.positionId, "pos-99");
    assert.equal(body.side, "BUY");
    assert.equal(body.quantity, 0.005);
    assert.equal(body.reduceOnly, true);
    assert.equal(body.type, "MARKET");
  });

  it("getOpenPositions filters by symbol", async () => {
    const client = new NiyamClient({ apiKey: "k", apiSecret: "s" });
    mock.method(client, "_requestJson", async () => [
      { positionId: "1", contractPair: "BTCINR" },
      { positionId: "2", contractPair: "ETHINR" },
    ]);

    const filtered = await client.getOpenPositions({ symbol: "BTCINR" });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].positionId, "1");
  });
});

describe("TestTradingBotWorkflow", () => {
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

  it("no positions short circuits", async () => {
    const client = makeMockClient();
    const bot = new TradingBot(makeConfig({ placeNewOrder: false }), {
      client,
      logger: silentLogger,
    });
    const result = await bot.runCycle();

    assert.equal(result.noPositions, true);
    assert.deepEqual(result.decisions, []);
    assert.equal(client.placeOrder.mock.callCount(), 0);
    assert.equal(client.closePosition.mock.callCount(), 0);
  });

  it("place new order enabled in live mode", async () => {
    const client = makeMockClient({
      placeOrder: mock.fn(async () => ({ status: "PLACED" })),
    });
    const bot = new TradingBot(
      makeConfig({
        dryRun: false,
        placeNewOrder: true,
        strategyMode: "FIXED",
        side: "SELL",
        quantity: 0.002,
      }),
      { client, logger: silentLogger }
    );
    const result = await bot.runCycle();

    assert.equal(client.placeOrder.mock.callCount(), 1);
    assert.deepEqual(client.placeOrder.mock.calls[0].arguments[0], {
      symbol: "BTCINR",
      side: "SELL",
      quantity: 0.002,
      orderType: "MARKET",
      marginAsset: "INR",
    });
    assert.deepEqual(result.newOrderResponse, { status: "PLACED" });
  });

  it("hold when profit not above double fees", async () => {
    const client = makeMockClient({
      getOpenPositions: mock.fn(async () => [
        {
          positionId: "p1",
          contractPair: "BTCINR",
          positionType: "LONG",
          quantity: 0.01,
          positionAmount: 50000,
          entryPrice: 5000000,
        },
      ]),
      // Profit = (5001000 - 5000000) * 0.01 = 10.0; fees = 6.0 -> threshold = 12.0 => HOLD
      getMarkPrice: mock.fn(async () => 5001000.0),
      getTradeHistory: mock.fn(async () => [
        { positionId: "p1", fee: "-4.0" },
        { positionId: "p1", fee: "2.0" },
        { positionId: "other", fee: "100.0" },
      ]),
    });

    const bot = new TradingBot(makeConfig({ dryRun: false }), { client, logger: silentLogger });
    const result = await bot.runCycle();

    assert.equal(result.decisions.length, 1);
    const d = result.decisions[0];
    assert.equal(d.action, "HOLD");
    assert.equal(d.shouldClose, false);
    assertClose(d.profit, 10.0);
    assertClose(d.feesPaidSoFar, 6.0);
    assertClose(d.feeThreshold, 12.0);
    assert.equal(client.closePosition.mock.callCount(), 0);
  });

  it("dry run logs without closing when profit exceeds double fees", async () => {
    const client = makeMockClient({
      getOpenPositions: mock.fn(async () => [
        {
          positionId: "p2",
          contractPair: "BTCINR",
          positionType: "SHORT",
          quantity: 0.01,
          positionAmount: 50000,
          entryPrice: 5000000,
        },
      ]),
      // SHORT profit = -1 * (4990000 - 5000000) * 0.01 = 100.0; fees = 10.0 -> threshold = 20.0
      getMarkPrice: mock.fn(async () => 4990000.0),
      getTradeHistory: mock.fn(async () => [{ positionId: "p2", fee: 10.0 }]),
    });

    const bot = new TradingBot(makeConfig({ dryRun: true }), { client, logger: silentLogger });
    const result = await bot.runCycle();

    const d = result.decisions[0];
    assert.equal(d.action, "DRY_RUN_CLOSE");
    assert.equal(d.shouldClose, true);
    assertClose(d.profit, 100.0);
    assert.equal(client.closePosition.mock.callCount(), 0);
  });

  it("live closes position when profit exceeds double fees", async () => {
    const position = {
      positionId: "p3",
      contractPair: "BTCINR",
      positionType: "LONG",
      quantity: 0.01,
      positionAmount: 50000,
      entryPrice: 5000000,
    };
    const client = makeMockClient({
      getOpenPositions: mock.fn(async () => [position]),
      getMarkPrice: mock.fn(async () => 5005000.0), // profit = 50.0
      getTradeHistory: mock.fn(async () => [{ positionId: "p3", fee: 5.0 }]), // threshold = 10.0
      closePosition: mock.fn(async () => ({ orderId: "closed-123" })),
    });

    const bot = new TradingBot(makeConfig({ dryRun: false }), { client, logger: silentLogger });
    const result = await bot.runCycle();

    const d = result.decisions[0];
    assert.equal(d.action, "CLOSED");
    assert.deepEqual(d.closeOrderResponse, { orderId: "closed-123" });
    assert.equal(client.closePosition.mock.callCount(), 1);
    assert.deepEqual(client.closePosition.mock.calls[0].arguments[0], position);
  });

  it("live closes position when loss exceeds double fees if enabled", async () => {
    const position = {
      positionId: "p-loss",
      contractPair: "HYPEINR",
      positionType: "SHORT",
      quantity: 0.1,
      entryPrice: 6064.4,
    };
    const client = makeMockClient({
      getOpenPositions: mock.fn(async () => [position]),
      getMarkPrice: mock.fn(async () => 6073.0), // pnl = -0.86; |pnl| > 0.70
      getTradeHistory: mock.fn(async () => [{ positionId: "p-loss", fee: 0.35 }]),
      closePosition: mock.fn(async () => ({ orderId: "sl-123" })),
    });

    const bot = new TradingBot(makeConfig({ dryRun: false, closeOnLoss: true }), {
      client,
      logger: silentLogger,
    });
    const result = await bot.runCycle();

    assert.equal(result.decisions[0].action, "CLOSED");
    assert.equal(client.closePosition.mock.callCount(), 1);
    assert.deepEqual(client.closePosition.mock.calls[0].arguments[0], position);
  });

  it("fails closed to HOLD when mark price is missing", async () => {
    const client = makeMockClient({
      getOpenPositions: mock.fn(async () => [
        {
          positionId: "p4",
          contractPair: "BTCINR",
          positionType: "LONG",
          quantity: 0.01,
          entryPrice: 5000000,
          realizedProfit: 25.0,
        },
      ]),
      getMarkPrice: mock.fn(async () => null),
      getTradeHistory: mock.fn(async () => [{ positionId: "p4", fee: 5.0 }]),
    });

    const bot = new TradingBot(makeConfig({ dryRun: false }), { client, logger: silentLogger });
    const result = await bot.runCycle();

    const d = result.decisions[0];
    assert.equal(d.action, "HOLD");
    assert.equal(d.shouldClose, false);
    assert.equal(client.closePosition.mock.callCount(), 0);
  });
});

describe("TestEndToEndLocalHTTP", () => {
  it("full HTTP cycle with HMAC verification", async () => {
    const mockSrv = await startMockServer({ apiKey: "e2e-key", apiSecret: "e2e-secret" });
    try {
      // Profit = (7_520_000 - 7_500_000) * 0.001 = 20.0; fees = 4.50 -> threshold = 9.0 => triggers close
      const dryCfg = makeConfig({
        apiKey: "e2e-key",
        apiSecret: "e2e-secret",
        dryRun: true,
        fapiBaseUrl: mockSrv.baseUrl,
        apiBaseUrl: mockSrv.baseUrl,
      });
      const dryResult = await new TradingBot(dryCfg, { logger: silentLogger }).runCycle();
      assert.equal(dryResult.decisions.length, 1);
      assert.equal(dryResult.decisions[0].action, "DRY_RUN_CLOSE");
      assertClose(dryResult.decisions[0].profit, 20.0);
      assert.equal(mockSrv.state.orders.length, 0);

      // Now run in live mode against the mock server and confirm close order is signed & accepted
      const liveCfg = makeConfig({
        apiKey: "e2e-key",
        apiSecret: "e2e-secret",
        dryRun: false,
        fapiBaseUrl: mockSrv.baseUrl,
        apiBaseUrl: mockSrv.baseUrl,
      });
      const liveResult = await new TradingBot(liveCfg, { logger: silentLogger }).runCycle();
      assert.equal(liveResult.decisions[0].action, "CLOSED");
      assert.equal(mockSrv.state.orders.length, 1);
      assert.equal(mockSrv.state.orders[0].request.side, "SELL");
      assert.equal(mockSrv.state.orders[0].request.reduceOnly, true);
      assert.deepEqual(mockSrv.state.positions, []);
    } finally {
      await mockSrv.close();
    }
  });
});
