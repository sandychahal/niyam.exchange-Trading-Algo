#!/usr/bin/env node
/**
 * Local mock Niyam Exchange HTTP server for end-to-end local testing.
 * Verifies `api-key`, timestamp freshness, and HMAC-SHA256 `signature` headers.
 */

import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { BotConfig } from "./config.js";

const MAX_BODY_BYTES = 64 * 1024; // 64 KiB
const DEFAULT_MAX_CLOCK_SKEW_MS = 60_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function safeEqualString(a, b) {
  const bufA = Buffer.from(String(a ?? ""), "utf8");
  const bufB = Buffer.from(String(b ?? ""), "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

class HttpRequestError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

export class MockExchangeState {
  #apiSecret;

  constructor({ apiKey, apiSecret, maxClockSkewMs = DEFAULT_MAX_CLOCK_SKEW_MS }) {
    this.apiKey = String(apiKey ?? "");
    this.#apiSecret = String(apiSecret ?? "");
    this.maxClockSkewMs = maxClockSkewMs;
    this.markPrices = { BTCINR: 7_520_000.0 };
    this.positions = [
      {
        positionId: "mock-pos-001",
        contractPair: "BTCINR",
        positionType: "LONG",
        quantity: 0.001,
        positionAmount: 7500.0,
        entryPrice: 7_500_000.0,
        marginAsset: "INR",
        realizedProfit: 0.0,
      },
    ];
    this.trades = [{ positionId: "mock-pos-001", symbol: "BTCINR", fee: "4.50" }];
    this.orders = [];
    this.preferences = [];
  }

  verifyTimestamp(timestampRaw) {
    if (this.maxClockSkewMs === null || this.maxClockSkewMs === undefined) {
      return true;
    }
    const ts = Number(timestampRaw);
    if (!Number.isFinite(ts)) {
      return false;
    }
    return Math.abs(Date.now() - ts) <= this.maxClockSkewMs;
  }

  verifySignature(payload, providedKey, providedSig, timestampRaw = null) {
    if (!providedKey || !providedSig) {
      return false;
    }
    if (!safeEqualString(providedKey, this.apiKey)) {
      return false;
    }
    if (timestampRaw !== null && !this.verifyTimestamp(timestampRaw)) {
      return false;
    }
    const expected = crypto
      .createHmac("sha256", this.#apiSecret)
      .update(String(payload), "utf8")
      .digest("hex");

    return safeEqualString(providedSig, expected);
  }
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) {
    return;
  }
  const encoded = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": encoded.length,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(encoded);
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        aborted = true;
        req.pause();
        reject(new HttpRequestError(413, `Request body exceeds limit of ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!aborted) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    req.on("error", (err) => {
      if (!aborted) {
        reject(err);
      }
    });
  });
}

function parseJsonBody(rawBody) {
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpRequestError(400, "JSON body must be an object");
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpRequestError) {
      throw err;
    }
    throw new HttpRequestError(400, "Malformed JSON request body");
  }
}

export function createMockHandler(state) {
  return async (req, res) => {
    try {
      const fullUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = fullUrl.pathname;
      const rawQuery = (req.url || "").includes("?")
        ? (req.url || "").slice((req.url || "").indexOf("?") + 1)
        : "";
      const apiKeyHeader = req.headers["api-key"];
      const sigHeader = req.headers["signature"];

      if (req.method === "GET") {
        if (pathname.startsWith("/v1/market/ticker24Hr/")) {
          let symbol;
          try {
            symbol = decodeURIComponent(pathname.slice("/v1/market/ticker24Hr/".length));
          } catch {
            sendJson(res, 400, { error: "Malformed symbol encoding" });
            return;
          }
          const price = state.markPrices[symbol] ?? 7_500_000.0;
          sendJson(res, 200, {
            data: { s: symbol, c: String(price), h: String(price * 1.05), l: String(price * 0.95) },
          });
          return;
        }

        if (pathname === "/v1/market/ticker24Hr") {
          const symbol = fullUrl.searchParams.get("symbol") || "BTCINR";
          const price = state.markPrices[symbol] ?? 7_500_000.0;
          sendJson(res, 200, {
            data: { s: symbol, c: String(price), h: String(price * 1.05), l: String(price * 0.95) },
          });
          return;
        }

        if (pathname === "/v1/positions/OPEN") {
          const ts = fullUrl.searchParams.get("timestamp");
          if (!state.verifySignature(rawQuery, apiKeyHeader, sigHeader, ts)) {
            sendJson(res, 401, { error: "Invalid API key, timestamp, or signature" });
            return;
          }
          sendJson(res, 200, state.positions);
          return;
        }

        if (pathname === "/v1/user-data/trade-history") {
          const ts = fullUrl.searchParams.get("timestamp");
          if (!state.verifySignature(rawQuery, apiKeyHeader, sigHeader, ts)) {
            sendJson(res, 401, { error: "Invalid API key, timestamp, or signature" });
            return;
          }
          sendJson(res, 200, { data: state.trades });
          return;
        }

        sendJson(res, 404, { error: `Unknown endpoint: ${pathname}` });
        return;
      }

      if (req.method === "POST") {
        const rawBody = await readBody(req);

        if (pathname === "/v1/exchange/update/preference") {
          const pref = parseJsonBody(rawBody);
          if (!state.verifySignature(rawBody, apiKeyHeader, sigHeader, pref.timestamp)) {
            sendJson(res, 401, { error: "Invalid API key, timestamp, or signature" });
            return;
          }
          state.preferences.push(pref);
          sendJson(res, 200, {
            updatedLeverage: pref.leverage,
            contractName: pref.contractName,
          });
          return;
        }

        if (pathname === "/v1/order/place-order") {
          const order = parseJsonBody(rawBody);
          if (!state.verifySignature(rawBody, apiKeyHeader, sigHeader, order.timestamp)) {
            sendJson(res, 401, { error: "Invalid API key, timestamp, or signature" });
            return;
          }
          const orderResp = {
            orderId: `mock-ord-${state.orders.length + 1}`,
            status: "FILLED",
            request: order,
          };
          state.orders.push(orderResp);
          if (order.reduceOnly && order.positionId) {
            state.positions = state.positions.filter((p) => p.positionId !== order.positionId);
          }
          sendJson(res, 200, orderResp);
          return;
        }

        sendJson(res, 404, { error: `Unknown endpoint: ${pathname}` });
        return;
      }

      sendJson(res, 405, { error: `Method not allowed: ${req.method}` });
    } catch (err) {
      if (err instanceof HttpRequestError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      sendJson(res, 500, { error: "Internal mock server error" });
    }
  };
}

export async function startMockServer({
  apiKey,
  apiSecret,
  host = "127.0.0.1",
  port = 0,
  allowRemote = false,
  maxClockSkewMs = DEFAULT_MAX_CLOCK_SKEW_MS,
}) {
  if (!allowRemote && !LOOPBACK_HOSTS.has(String(host).toLowerCase())) {
    throw new Error(
      `Refusing to bind mock server to non-loopback host ${JSON.stringify(host)} without allowRemote=true.`
    );
  }
  const state = new MockExchangeState({ apiKey, apiSecret, maxClockSkewMs });
  const server = http.createServer(createMockHandler(state));
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const baseUrl = `http://${host}:${address.port}`;
  const close = () =>
    new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return { server, state, baseUrl, port: address.port, close };
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    allowPositionals: false,
    options: {
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "8787" },
      "api-key": { type: "string" },
      "api-secret": { type: "string" },
      "env-file": { type: "string" },
      "allow-remote": { type: "boolean", default: false },
    },
  });

  // Never load live .env production credentials by default; use isolated mock defaults
  // unless explicit --api-key/--api-secret or --env-file is provided.
  let apiKey = values["api-key"] || "mock-api-key";
  let apiSecret = values["api-secret"] || "mock-api-secret";
  if (values["env-file"]) {
    const cfg = BotConfig.fromEnv({ envFile: values["env-file"] });
    apiKey = cfg.apiKey;
    apiSecret = cfg.apiSecret;
  }

  const port = Number.parseInt(values.port, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${values.port}`);
  }

  const { baseUrl, close } = await startMockServer({
    apiKey,
    apiSecret,
    host: values.host,
    port,
    allowRemote: values["allow-remote"],
  });

  console.log(`Mock Niyam Exchange server listening on ${baseUrl}`);

  const shutdown = async () => {
    await close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
