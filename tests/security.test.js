/** Security & trading-safety regression tests covering all audit findings. */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, mock } from "node:test";
import util from "node:util";

import {
  BotConfig,
  DirectionSelector,
  MarketSnapshot,
  NiyamAPIError,
  NiyamClient,
  TradingBot,
  loadDotenv,
  parseBool,
  sanitizeLogMessage,
  validateBaseUrl,
  validateSymbol,
} from "../src/index.js";
import { startMockServer } from "../src/mockServer.js";

const silentLogger = {
  debug() {},
  info() {},
  warning() {},
  error() {},
};

function makeConfig(overrides = {}) {
  return new BotConfig({
    apiKey: "sec-test-key-1234",
    apiSecret: "super-secret-value-9999",
    symbol: "HYPEINR",
    dryRun: true,
    placeNewOrder: false,
    side: "BUY",
    quantity: 0.1,
    orderType: "MARKET",
    marginAsset: "INR",
    leverage: 20,
    ...overrides,
  });
}

function makeMockClient(overrides = {}) {
  return {
    getMarketSnapshot: mock.fn(async () => new MarketSnapshot({ markPrice: 6500 })),
    getOpenPositions: mock.fn(async () => []),
    getMarkPrice: mock.fn(async () => 6500),
    getTradeHistory: mock.fn(async () => []),
    placeOrder: mock.fn(async () => ({ orderId: "ord-1" })),
    updatePreference: mock.fn(async () => ({ ok: true })),
    closePosition: mock.fn(async () => ({ orderId: "close-1" })),
    ...overrides,
  };
}

describe("Security: Dry-Run & Fail-Closed Trading Safety (C1, C2)", () => {
  it("C1: DRY_RUN=true blocks placeOrder and updatePreference when placeNewOrder=true", async () => {
    const client = makeMockClient();
    const bot = new TradingBot(
      makeConfig({
        dryRun: true,
        placeNewOrder: true,
        strategyMode: "FIXED",
        side: "BUY",
        leverage: 50,
      }),
      { client, logger: silentLogger }
    );

    const result = await bot.runCycle();
    assert.equal(client.updatePreference.mock.callCount(), 0);
    assert.equal(client.placeOrder.mock.callCount(), 0);
    assert.ok(result.dryRunOrder !== null);
    assert.equal(result.dryRunOrder.side, "BUY");
    assert.equal(result.dryRunOrder.quantity, 0.1);
  });

  it("C2: fails closed when base quantity is missing (never uses positionAmount)", async () => {
    const client = makeMockClient({
      getOpenPositions: mock.fn(async () => [
        {
          positionId: "p-noqty",
          contractPair: "HYPEINR",
          positionType: "LONG",
          positionAmount: 650.0,
          entryPrice: 6000.0,
        },
      ]),
      getMarkPrice: mock.fn(async () => 6500.0),
      getTradeHistory: mock.fn(async () => [{ positionId: "p-noqty", fee: 0.3 }]),
    });

    const bot = new TradingBot(makeConfig({ dryRun: false }), { client, logger: silentLogger });
    const result = await bot.runCycle();
    assert.equal(result.decisions[0].action, "HOLD");
    assert.equal(client.closePosition.mock.callCount(), 0);

    const realClient = new NiyamClient({ apiKey: "k", apiSecret: "s" });
    await assert.rejects(
      () =>
        realClient.closePosition({
          positionId: "p-noqty",
          contractPair: "HYPEINR",
          positionType: "LONG",
          positionAmount: 650.0,
        }),
      /missing or invalid base quantity/
    );
  });

  it("C2: fails closed on invalid positionType in evaluatePosition and closePosition", async () => {
    const client = makeMockClient({
      getOpenPositions: mock.fn(async () => [
        {
          positionId: "p-badtype",
          contractPair: "HYPEINR",
          positionType: "UNKNOWN",
          quantity: 0.1,
          entryPrice: 6000.0,
        },
      ]),
      getMarkPrice: mock.fn(async () => 6500.0),
    });

    const bot = new TradingBot(makeConfig({ dryRun: false }), { client, logger: silentLogger });
    const result = await bot.runCycle();
    assert.equal(result.decisions[0].action, "HOLD");
    assert.equal(client.closePosition.mock.callCount(), 0);

    const realClient = new NiyamClient({ apiKey: "k", apiSecret: "s" });
    await assert.rejects(
      () =>
        realClient.closePosition({
          positionId: "p-badtype",
          contractPair: "HYPEINR",
          positionType: "UNKNOWN",
          quantity: 0.1,
        }),
      /invalid positionType/
    );
  });

  it("C2: zero recorded fees uses minTakerFeeRate floor to avoid hair-trigger close", async () => {
    const client = makeMockClient({
      getOpenPositions: mock.fn(async () => [
        {
          positionId: "p-nofee",
          contractPair: "HYPEINR",
          positionType: "LONG",
          quantity: 0.1,
          entryPrice: 6000.0,
        },
      ]),
      // PnL = (6001 - 6000) * 0.1 = 0.10 INR; min fee floor = 600 * 0.0005 = 0.30 -> threshold = 0.60
      getMarkPrice: mock.fn(async () => 6001.0),
      getTradeHistory: mock.fn(async () => []),
    });

    const bot = new TradingBot(makeConfig({ dryRun: false, minTakerFeeRate: 0.0005 }), {
      client,
      logger: silentLogger,
    });
    const result = await bot.runCycle();
    assert.equal(result.decisions[0].action, "HOLD");
    assert.ok(result.decisions[0].feeThreshold > 0.59);
    assert.equal(client.closePosition.mock.callCount(), 0);
  });
});

describe("Security: Strict Config, Secrets Redaction & Validation (C3, H1, H2, H4, M1)", () => {
  it("C3: parseBool throws on unrecognized strings and loadDotenv strips inline comments", () => {
    assert.throws(() => parseBool("ture", true, "DRY_RUN"), /Invalid boolean value/);
    assert.throws(() => parseBool("true # comment", true, "DRY_RUN"), /Invalid boolean value/);
    assert.equal(parseBool("true", false), true);
    assert.equal(parseBool("false", true), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "niyam-sec-"));
    const envPath = path.join(tmpDir, ".env");
    try {
      fs.writeFileSync(
        envPath,
        [
          "NIYAM_API_KEY=k123",
          'NIYAM_API_SECRET="sec#with#hash"',
          "DRY_RUN=true # keep safe",
          "SYMBOL=HYPEINR # pair",
        ].join("\n"),
        { mode: 0o600 }
      );
      const loaded = loadDotenv(envPath, {}, { warnOnLoosePermissions: false });
      assert.equal(loaded.DRY_RUN, "true");
      assert.equal(loaded.SYMBOL, "HYPEINR");
      assert.equal(loaded.NIYAM_API_SECRET, "sec#with#hash");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("M1: BotConfig.fromEnv does not mutate process.env and redacts secrets on inspect/JSON", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "niyam-env-"));
    const envPath = path.join(tmpDir, ".env");
    const uniqueKey = "TEMP_ISOLATED_TEST_SECRET_KEY";
    try {
      fs.writeFileSync(
        envPath,
        `NIYAM_API_KEY=dummy-test-key-8888\nNIYAM_API_SECRET=dummy-test-secret-7777\n${uniqueKey}=isolated\n`,
        { mode: 0o600 }
      );
      const cfg = BotConfig.fromEnv({ envFile: envPath, env: {} });
      assert.equal(process.env[uniqueKey], undefined);

      const jsonStr = JSON.stringify(cfg);
      const inspectStr = util.inspect(cfg);
      assert.ok(!jsonStr.includes("dummy-test-secret-7777"));
      assert.ok(!inspectStr.includes("dummy-test-secret-7777"));
      assert.ok(jsonStr.includes("[REDACTED]"));

      const client = new NiyamClient({ apiKey: cfg.apiKey, apiSecret: cfg.apiSecret });
      assert.ok(!JSON.stringify(client).includes("dummy-test-secret-7777"));
      assert.ok(!util.inspect(client).includes("dummy-test-secret-7777"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("H2: validateBaseUrl enforces HTTPS for remote hosts and rejects embedded credentials", () => {
    assert.equal(
      validateBaseUrl("https://api.niyam.exchange/"),
      "https://api.niyam.exchange"
    );
    assert.equal(validateBaseUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787");
    assert.throws(() => validateBaseUrl("http://api.niyam.exchange"), /must use https/);
    assert.throws(() => validateBaseUrl("ftp://api.niyam.exchange"), /must use https/);
    assert.throws(
      () => validateBaseUrl("https://user:pass@api.niyam.exchange"),
      /embedded credentials/
    );
  });

  it("H4: rejects NaN, out-of-range caps, and blocks orders exceeding maxNotional", async () => {
    assert.throws(() => makeConfig({ quantity: Number.NaN }), /Invalid number/);
    assert.throws(() => makeConfig({ quantity: 500, maxOrderQuantity: 100 }), /<= 100/);
    assert.throws(() => makeConfig({ leverage: 250, maxLeverage: 100 }), /<= 100/);
    assert.throws(() => makeConfig({ intervalMinutes: "abc" }), /Invalid number/);
    assert.throws(() => makeConfig({ side: "INVALID" }), /Invalid SIDE/);
    assert.throws(() => new DirectionSelector({ fastPeriod: Number.NaN }), /positive integers/);
    assert.throws(() => new DirectionSelector({ deadzonePct: Number.NaN }), /finite number/);

    // Notional cap: markPrice 6500 * qty 2 = 13000 > maxNotional 5000
    const client = makeMockClient({
      getMarketSnapshot: mock.fn(async () => new MarketSnapshot({ markPrice: 6500 })),
    });
    const bot = new TradingBot(
      makeConfig({
        dryRun: false,
        placeNewOrder: true,
        strategyMode: "FIXED",
        quantity: 2,
        maxNotional: 5000,
      }),
      { client, logger: silentLogger }
    );
    await bot.runCycle();
    assert.equal(client.placeOrder.mock.callCount(), 0);
  });
});

describe("Security: Client Injection, Parsing, Redirects & Logging (H2, H3, M3, L1)", () => {
  it("H3: rejects invalid symbols and encodes query params safely", async () => {
    assert.throws(() => validateSymbol("BTCINR&admin=1"), /Invalid SYMBOL/);
    assert.throws(() => validateSymbol("../secret"), /Invalid SYMBOL/);

    const client = new NiyamClient({ apiKey: "k", apiSecret: "s", logger: silentLogger });
    await assert.rejects(
      () => client.getTradeHistory({ symbol: "BTCINR&evil=1" }),
      /Invalid SYMBOL/
    );
    await assert.rejects(
      () => client.getTradeHistory({ symbol: "BTCINR", sortOrder: "sideways" }),
      /Invalid sortOrder/
    );
  });

  it("M3: getOpenPositions ignores non-position wrapper objects", async () => {
    const client = new NiyamClient({ apiKey: "k", apiSecret: "s", logger: silentLogger });
    mock.method(client, "_requestJson", async () => ({ status: "ok", message: "no positions" }));
    const positions = await client.getOpenPositions();
    assert.deepEqual(positions, []);
  });

  it("L1: sanitizeLogMessage neutralizes CRLF log forging and ANSI escapes", () => {
    const dirty = "pair=BTCINR\r\nFAKE | ERROR | injected\x1B[31mRED\x1B[0m";
    const clean = sanitizeLogMessage(dirty);
    assert.ok(!clean.includes("\n"));
    assert.ok(!clean.includes("\r"));
    assert.ok(!clean.includes("\x1B"));
    assert.ok(clean.includes("\\r\\n"));
  });

  it("L1 & H2: _requestJson sets redirect=error and throws NiyamAPIError on HTML 200", async () => {
    const client = new NiyamClient({ apiKey: "k", apiSecret: "s", logger: silentLogger });
    const origFetch = globalThis.fetch;
    let capturedOpts = null;
    globalThis.fetch = async (_url, opts) => {
      capturedOpts = opts;
      return new Response("<html>Bad Gateway</html>", { status: 200 });
    };
    try {
      await assert.rejects(
        () => client.getTicker24Hr("BTCINR"),
        (err) => err instanceof NiyamAPIError && /Invalid JSON response/.test(err.message)
      );
      assert.equal(capturedOpts.redirect, "error");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("Security: Persistent Risk State & Dedup Guard (H5)", () => {
  it("H5: persists consecutiveLosses and lastCloseTs across restarts with 0600 permissions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "niyam-state-"));
    const stateFile = path.join(tmpDir, "state.json");
    try {
      const client = makeMockClient({
        closePosition: mock.fn(async () => ({ id: "sl-1" })),
        getTradeHistory: mock.fn(async () => [{ positionId: "p1", fee: 0.3 }]),
        getMarkPrice: mock.fn(async () => 6020.0),
      });

      const cfg = makeConfig({ dryRun: false, closeOnLoss: true, stateFile });
      const bot1 = new TradingBot(cfg, { client, clock: () => 2000.0, logger: silentLogger });
      await bot1.evaluatePosition({
        positionId: "p1",
        contractPair: "HYPEINR",
        positionType: "SHORT",
        quantity: 0.1,
        entryPrice: 6000.0,
      });

      assert.equal(bot1.consecutiveLosses, 1);
      assert.equal(bot1.lastCloseTs, 2000.0);
      if (process.platform !== "win32") {
        const mode = fs.statSync(stateFile).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      // New bot instance loads persisted state
      const bot2 = new TradingBot(cfg, { client, clock: () => 2010.0, logger: silentLogger });
      assert.equal(bot2.consecutiveLosses, 1);
      assert.equal(bot2.lastCloseTs, 2000.0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("H5: dedup guard blocks rapid duplicate order submission within cooldown", async () => {
    let now = 5000.0;
    const client = makeMockClient({
      placeOrder: mock.fn(async () => ({ orderId: "ord-1" })),
      getOpenPositions: mock.fn(async () => []),
    });
    const bot = new TradingBot(
      makeConfig({
        dryRun: false,
        placeNewOrder: true,
        strategyMode: "FIXED",
        cooldownSeconds: 30,
      }),
      { client, clock: () => now, logger: silentLogger }
    );

    await bot.runCycle();
    assert.equal(client.placeOrder.mock.callCount(), 1);

    // 5s later exchange still reports flat (e.g. delayed indexing) -> dedup guard blocks re-order
    now = 5005.0;
    await bot.runCycle();
    assert.equal(client.placeOrder.mock.callCount(), 1);
  });
});

describe("Security: Mock Server Hardening (M2)", () => {
  it("M2: rejects non-loopback host, stale timestamps, malformed JSON/URI, and oversized bodies", async () => {
    await assert.rejects(
      () => startMockServer({ apiKey: "k", apiSecret: "s", host: "0.0.0.0" }),
      /non-loopback/
    );

    const srv = await startMockServer({ apiKey: "mock-k", apiSecret: "mock-s" });
    try {
      // Malformed percent-encoding returns 400 (no crash)
      const badUri = await fetch(`${srv.baseUrl}/v1/market/ticker24Hr/%E0%A4%A`);
      assert.equal(badUri.status, 400);

      // Malformed JSON returns 400 (no crash)
      const badJson = await fetch(`${srv.baseUrl}/v1/order/place-order`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "api-key": "mock-k", signature: "deadbeef" },
        body: "{not-json",
      });
      assert.equal(badJson.status, 400);

      // Oversized body (> 64KB) returns 413
      const huge = await fetch(`${srv.baseUrl}/v1/order/place-order`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "x".repeat(70 * 1024),
      });
      assert.equal(huge.status, 413);

      // Stale timestamp fails replay protection with 401
      const staleClient = new NiyamClient({
        apiKey: "mock-k",
        apiSecret: "mock-s",
        fapiBaseUrl: srv.baseUrl,
        apiBaseUrl: srv.baseUrl,
        logger: silentLogger,
      });
      staleClient._timestampMs = () => String(Date.now() - 120_000);
      await assert.rejects(
        () => staleClient.getOpenPositions(),
        (err) => err instanceof NiyamAPIError && err.statusCode === 401
      );
    } finally {
      await srv.close();
    }
  });
});
