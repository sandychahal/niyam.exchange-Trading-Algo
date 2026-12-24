/** HTTP client and HMAC-SHA256 signing for Niyam Exchange APIs. */

import crypto from "node:crypto";

import { validateBaseUrl, validateSymbol } from "./config.js";
import { createLogger, sanitizeLogMessage } from "./logger.js";

const MAX_ERROR_BODY_CHARS = 512;
const VALID_SIDES = new Set(["BUY", "SELL"]);
const VALID_SORT_ORDERS = new Set(["asc", "desc"]);

export class NiyamAPIError extends Error {
  constructor(message, { statusCode = null, body = null } = {}) {
    super(message);
    this.name = "NiyamAPIError";
    this.statusCode = statusCode;
    this.body = body;
  }
}

export class MarketSnapshot {
  constructor({ markPrice = null, high24h = null, low24h = null, fundingRate = 0.0 } = {}) {
    this.markPrice = markPrice;
    this.high24h = high24h;
    this.low24h = low24h;
    this.fundingRate = fundingRate;
    Object.freeze(this);
  }
}

function truncateErrorBody(rawText) {
  const sanitized = sanitizeLogMessage(rawText || "");
  if (sanitized.length <= MAX_ERROR_BODY_CHARS) {
    return sanitized;
  }
  return `${sanitized.slice(0, MAX_ERROR_BODY_CHARS)}...[truncated]`;
}

function maskApiKey(key) {
  const str = String(key || "");
  if (str.length <= 4) {
    return "****";
  }
  return `${"*".repeat(Math.min(8, str.length - 4))}${str.slice(-4)}`;
}

export class NiyamClient {
  #apiSecret;

  constructor({
    apiKey,
    apiSecret,
    fapiBaseUrl = "https://api.niyam.exchange",
    apiBaseUrl = "https://api.niyam.exchange",
    timeout = 30,
    logger = createLogger("niyam_bot.client"),
  }) {
    const cleanKey = String(apiKey ?? "").trim();
    const cleanSecret = String(apiSecret ?? "").trim();
    if (!cleanKey || !cleanSecret) {
      throw new Error("apiKey and apiSecret must be non-empty strings.");
    }
    const parsedTimeout = Number(timeout);
    if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0 || parsedTimeout > 300) {
      throw new Error(`Invalid client timeout: ${timeout}`);
    }

    this.apiKey = cleanKey;
    this.#apiSecret = cleanSecret;
    this.fapiBaseUrl = validateBaseUrl(fapiBaseUrl, "fapiBaseUrl");
    this.apiBaseUrl = validateBaseUrl(apiBaseUrl, "apiBaseUrl");
    this.timeout = parsedTimeout;
    this._logger = logger;
  }

  toJSON() {
    return {
      apiKey: maskApiKey(this.apiKey),
      apiSecret: "[REDACTED]",
      fapiBaseUrl: this.fapiBaseUrl,
      apiBaseUrl: this.apiBaseUrl,
      timeout: this.timeout,
    };
  }

  [Symbol.for("nodejs.util.inspect.custom")]() {
    return this.toJSON();
  }

  _timestampMs() {
    return String(Date.now());
  }

  /** Compute hex HMAC-SHA256 signature matching the Niyam Exchange API spec. */
  sign(payload) {
    return crypto
      .createHmac("sha256", this.#apiSecret)
      .update(String(payload), "utf8")
      .digest("hex");
  }

  async _requestJson({ method, url, headers = {}, body = undefined }) {
    const reqHeaders = {
      "User-Agent": "niyam-algo-trading-bot/0.1",
      ...headers,
    };

    let response;
    try {
      response = await fetch(url, {
        method,
        headers: reqHeaders,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(this.timeout * 1000),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new NiyamAPIError(`Network error calling ${method} ${url}: ${reason}`);
    }

    const rawText = await response.text();
    if (!response.ok) {
      const safeBody = truncateErrorBody(rawText || response.statusText);
      throw new NiyamAPIError(
        `HTTP ${response.status} calling ${method} ${url}: ${safeBody}`,
        { statusCode: response.status, body: safeBody }
      );
    }

    if (!rawText) {
      return null;
    }

    try {
      return JSON.parse(rawText);
    } catch (err) {
      const safeBody = truncateErrorBody(rawText);
      throw new NiyamAPIError(
        `Invalid JSON response calling ${method} ${url}: ${err instanceof Error ? err.message : String(err)} (body=${safeBody})`,
        { statusCode: response.status, body: safeBody }
      );
    }
  }

  /** Update leverage and/or margin mode for a contract (POST /v1/exchange/update/preference). */
  async updatePreference({ contractName, leverage = null, marginMode = null }) {
    const safeContract = validateSymbol(contractName);
    const body = {
      contractName: safeContract,
      timestamp: this._timestampMs(),
    };
    if (leverage !== null && leverage !== undefined) {
      const parsedLev = Number.parseInt(String(leverage), 10);
      if (!Number.isInteger(parsedLev) || parsedLev <= 0) {
        throw new Error(`Invalid leverage: ${leverage}`);
      }
      body.leverage = parsedLev;
    }
    if (marginMode !== null && marginMode !== undefined) {
      const mode = String(marginMode).trim().toUpperCase();
      if (mode !== "ISOLATED" && mode !== "CROSS") {
        throw new Error(`Invalid marginMode: ${marginMode}`);
      }
      body.marginMode = mode;
    }

    const payloadJson = JSON.stringify(body);
    const signature = this.sign(payloadJson);
    return this._requestJson({
      method: "POST",
      url: `${this.fapiBaseUrl}/v1/exchange/update/preference`,
      headers: {
        "api-key": this.apiKey,
        signature,
        "Content-Type": "application/json",
      },
      body: payloadJson,
    });
  }

  /** Place a new order (POST /v1/order/place-order). */
  async placeOrder({ symbol, side, quantity, orderType = "MARKET", marginAsset = "INR" }) {
    const safeSymbol = validateSymbol(symbol);
    const safeSide = String(side || "").trim().toUpperCase();
    if (!VALID_SIDES.has(safeSide)) {
      throw new Error(`Invalid order side: ${side}`);
    }
    const safeQty = Number(quantity);
    if (!Number.isFinite(safeQty) || safeQty <= 0) {
      throw new Error(`Invalid order quantity: ${quantity}`);
    }
    const safeType = String(orderType || "MARKET").trim().toUpperCase();
    if (safeType !== "MARKET" && safeType !== "LIMIT") {
      throw new Error(`Invalid orderType: ${orderType}`);
    }

    const body = {
      placeType: "ORDER_FORM",
      quantity: safeQty,
      side: safeSide,
      symbol: safeSymbol,
      reduceOnly: false,
      marginAsset: String(marginAsset || "INR").trim().toUpperCase(),
      type: safeType,
      timestamp: this._timestampMs(),
    };
    const payloadJson = JSON.stringify(body);
    const signature = this.sign(payloadJson);
    return this._requestJson({
      method: "POST",
      url: `${this.fapiBaseUrl}/v1/order/place-order`,
      headers: {
        "api-key": this.apiKey,
        signature,
        "Content-Type": "application/json",
      },
      body: payloadJson,
    });
  }

  /** Fetch open positions (GET /v1/positions/OPEN). */
  async getOpenPositions({ symbol = null } = {}) {
    const safeSymbol = validateSymbol(symbol, { allowNull: true });
    const queryString = new URLSearchParams({ timestamp: this._timestampMs() }).toString();
    const signature = this.sign(queryString);
    const response = await this._requestJson({
      method: "GET",
      url: `${this.fapiBaseUrl}/v1/positions/OPEN?${queryString}`,
      headers: {
        "api-key": this.apiKey,
        signature,
      },
    });

    let candidates;
    if (Array.isArray(response)) {
      candidates = response;
    } else if (response && typeof response === "object" && Array.isArray(response.data)) {
      candidates = response.data;
    } else if (
      response &&
      typeof response === "object" &&
      typeof response.contractPair === "string" &&
      response.contractPair.trim() !== ""
    ) {
      candidates = [response];
    } else {
      candidates = [];
    }

    // Reject wrapper/status objects that do not represent a valid position record.
    let positions = candidates.filter(
      (p) =>
        p &&
        typeof p === "object" &&
        typeof p.contractPair === "string" &&
        p.contractPair.trim() !== ""
    );

    if (safeSymbol) {
      positions = positions.filter((p) => p.contractPair.trim().toUpperCase() === safeSymbol);
    }
    return positions;
  }

  /** Fetch public 24h market ticker (GET /v1/market/ticker24Hr/{symbol}). */
  async getTicker24Hr(symbol) {
    const safeSymbol = validateSymbol(symbol);
    const encodedSymbol = encodeURIComponent(safeSymbol);
    return this._requestJson({
      method: "GET",
      url: `${this.apiBaseUrl}/v1/market/ticker24Hr/${encodedSymbol}`,
    });
  }

  /** Fetch mark/last price, 24h high/low, and optional funding rate for a symbol. */
  async getMarketSnapshot(symbol) {
    try {
      let ticker = await this.getTicker24Hr(symbol);
      if (ticker && typeof ticker === "object" && ticker.data && typeof ticker.data === "object") {
        ticker = ticker.data;
      }
      const item = Array.isArray(ticker) && ticker.length > 0 ? ticker[0] : ticker;
      if (!item || typeof item !== "object") {
        return new MarketSnapshot();
      }

      const pickFloat = (...keys) => {
        for (const key of keys) {
          if (item[key] !== undefined && item[key] !== null) {
            const num = Number(item[key]);
            if (Number.isFinite(num)) {
              return num;
            }
          }
        }
        return null;
      };

      const funding = pickFloat("fundingRate", "lastFundingRate", "r");
      return new MarketSnapshot({
        markPrice: pickFloat("c", "lastPrice", "price"),
        high24h: pickFloat("h", "highPrice", "high"),
        low24h: pickFloat("l", "lowPrice", "low"),
        fundingRate: funding !== null ? funding : 0.0,
      });
    } catch (err) {
      this._logger?.warning(
        `[MARKET DATA] Failed to fetch snapshot for ${symbol}: ${err instanceof Error ? err.message : String(err)}`
      );
      return new MarketSnapshot();
    }
  }

  /** Return current market price (`c`, `lastPrice`, or `price`) for a symbol. */
  async getMarkPrice(symbol) {
    const snapshot = await this.getMarketSnapshot(symbol);
    return snapshot.markPrice;
  }

  /** Fetch signed trade history (GET /v1/user-data/trade-history). */
  async getTradeHistory({ symbol, sortOrder = "desc", pageSize = 100 }) {
    const safeSymbol = validateSymbol(symbol);
    const safeSort = String(sortOrder || "desc").trim().toLowerCase();
    if (!VALID_SORT_ORDERS.has(safeSort)) {
      throw new Error(`Invalid sortOrder: ${sortOrder} (expected asc or desc)`);
    }
    const safePageSize = Number.parseInt(String(pageSize), 10);
    if (!Number.isInteger(safePageSize) || safePageSize < 1 || safePageSize > 1000) {
      throw new Error(`Invalid pageSize: ${pageSize}`);
    }

    const queryString = new URLSearchParams({
      sortOrder: safeSort,
      pageSize: String(safePageSize),
      symbol: safeSymbol,
      timestamp: this._timestampMs(),
    }).toString();
    const signature = this.sign(queryString);
    const response = await this._requestJson({
      method: "GET",
      url: `${this.fapiBaseUrl}/v1/user-data/trade-history?${queryString}`,
      headers: {
        "api-key": this.apiKey,
        signature,
      },
    });
    if (Array.isArray(response)) {
      return response;
    }
    if (response && typeof response === "object" && Array.isArray(response.data)) {
      return response.data;
    }
    return [];
  }

  /**
   * Close an open position via reduceOnly MARKET order.
   * Requires explicit base-asset `quantity` and valid `positionType` (LONG/SHORT);
   * never falls back to INR notional `positionAmount`.
   */
  async closePosition(position) {
    if (!position || typeof position !== "object") {
      throw new Error("Invalid position object passed to closePosition.");
    }
    const safeSymbol = validateSymbol(position.contractPair);
    const posType = String(position.positionType || "").trim().toUpperCase();
    if (posType !== "LONG" && posType !== "SHORT") {
      throw new Error(
        `Refusing to close position ${position.positionId}: invalid positionType=${JSON.stringify(position.positionType)}`
      );
    }

    const quantity = Number(position.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new Error(
        `Refusing to close position ${position.positionId}: missing or invalid base quantity=${JSON.stringify(position.quantity)}`
      );
    }

    const closeSide = posType === "SHORT" ? "BUY" : "SELL";

    const body = {
      placeType: "POSITION",
      positionId: position.positionId,
      quantity,
      side: closeSide,
      symbol: safeSymbol,
      reduceOnly: true,
      marginAsset: String(position.marginAsset || "INR").trim().toUpperCase(),
      type: "MARKET",
      timestamp: this._timestampMs(),
    };
    const payloadJson = JSON.stringify(body);
    const signature = this.sign(payloadJson);
    return this._requestJson({
      method: "POST",
      url: `${this.fapiBaseUrl}/v1/order/place-order`,
      headers: {
        "api-key": this.apiKey,
        signature,
        "Content-Type": "application/json",
      },
      body: payloadJson,
    });
  }
}
