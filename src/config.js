/** Configuration loading and strict validation for the Niyam Algo Trading Bot. */

import fs from "node:fs";
import path from "node:path";

const TRUTHY_VALUES = new Set(["1", "true", "yes", "y", "on"]);
const FALSY_VALUES = new Set(["0", "false", "no", "n", "off"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const VALID_SIDES = new Set(["BUY", "SELL"]);
const VALID_STRATEGY_MODES = new Set(["AUTO", "FIXED"]);
const VALID_ORDER_TYPES = new Set(["MARKET", "LIMIT"]);
const VALID_MARGIN_MODES = new Set(["ISOLATED", "CROSS"]);
const VALID_LOG_LEVELS = new Set(["DEBUG", "INFO", "WARNING", "ERROR"]);
const SYMBOL_REGEX = /^[A-Z0-9_-]{2,30}$/;
const ASSET_REGEX = /^[A-Z0-9]{2,12}$/;

/**
 * Strictly parse boolean configuration values.
 * Throws on unrecognized values so safety flags (e.g. DRY_RUN) never fail open.
 */
export function parseBool(value, defaultValue, fieldName = "boolean flag") {
  if (value === undefined || value === null || String(value).trim() === "") {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (TRUTHY_VALUES.has(normalized)) {
    return true;
  }
  if (FALSY_VALUES.has(normalized)) {
    return false;
  }
  throw new Error(
    `Invalid boolean value for ${fieldName}: ${JSON.stringify(String(value))} (expected true/false)`
  );
}

/**
 * Strip inline comments starting with `#` on unquoted .env values.
 */
function stripUnquotedComment(rawValue) {
  let value = rawValue.trim();
  if (
    value.length >= 2 &&
    value[0] === value[value.length - 1] &&
    (value[0] === "'" || value[0] === '"')
  ) {
    return value.slice(1, -1);
  }
  const commentIdx = value.search(/\s+#/);
  if (commentIdx !== -1) {
    value = value.slice(0, commentIdx).trim();
  }
  return value;
}

/**
 * Validate a symbol name against a strict allowlist.
 */
export function validateSymbol(symbol, { allowNull = false } = {}) {
  if (symbol === null || symbol === undefined || String(symbol).trim() === "") {
    if (allowNull) {
      return null;
    }
    throw new Error("SYMBOL must be a non-empty string.");
  }
  const normalized = String(symbol).trim().toUpperCase();
  if (!SYMBOL_REGEX.test(normalized)) {
    throw new Error(`Invalid SYMBOL: ${JSON.stringify(String(symbol))}`);
  }
  return normalized;
}

/**
 * Validate API base URL: enforce HTTPS for all non-loopback hosts and reject credentials.
 */
export function validateBaseUrl(rawUrl, fieldName = "baseUrl") {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(`${fieldName} must be a non-empty URL.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL for ${fieldName}: ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${fieldName} must not contain embedded credentials.`);
  }
  if (parsed.protocol === "https:") {
    return parsed.toString().replace(/\/+$/, "");
  }
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed.toString().replace(/\/+$/, "");
  }
  throw new Error(
    `${fieldName} must use https:// (http:// is only allowed for loopback hosts): ${parsed.protocol}//${parsed.host}`
  );
}

function parseFiniteFloat(raw, fieldName, { min = null, max = null, exclusiveMin = false } = {}) {
  const num = typeof raw === "number" ? raw : Number.parseFloat(String(raw));
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid number for ${fieldName}: ${JSON.stringify(raw)}`);
  }
  if (min !== null && (exclusiveMin ? num <= min : num < min)) {
    throw new Error(`${fieldName} must be ${exclusiveMin ? ">" : ">="} ${min}, got ${num}`);
  }
  if (max !== null && num > max) {
    throw new Error(`${fieldName} must be <= ${max}, got ${num}`);
  }
  return num;
}

function parseStrictInt(raw, fieldName, { min = null, max = null } = {}) {
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    throw new Error(`Invalid integer for ${fieldName}: ${JSON.stringify(raw)}`);
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Invalid integer for ${fieldName}: ${JSON.stringify(raw)}`);
  }
  if (min !== null && num < min) {
    throw new Error(`${fieldName} must be >= ${min}, got ${num}`);
  }
  if (max !== null && num > max) {
    throw new Error(`${fieldName} must be <= ${max}, got ${num}`);
  }
  return num;
}

function maskSecret(val) {
  if (!val) {
    return "";
  }
  const str = String(val);
  if (str.length <= 4) {
    return "****";
  }
  return `${"*".repeat(Math.min(8, str.length - 4))}${str.slice(-4)}`;
}

/**
 * Load simple KEY=VALUE pairs from a .env file into `targetEnv` (defaults to a new object
 * rather than mutating global process.env) without overriding existing keys.
 */
export function loadDotenv(filePath, targetEnv = {}, { warnOnLoosePermissions = true } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return targetEnv;
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    return targetEnv;
  }

  if (warnOnLoosePermissions && process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    console.warn(
      `[SECURITY WARNING] Env file ${path.basename(filePath)} has overly permissive mode ` +
        `0${(stat.mode & 0o777).toString(8)}; recommend running: chmod 600 ${filePath}`
    );
  }

  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    const value = stripUnquotedComment(line.slice(eqIndex + 1));
    if (!(key in targetEnv)) {
      targetEnv[key] = value;
    }
  }
  return targetEnv;
}

export class BotConfig {
  #apiSecret;

  constructor({
    apiKey,
    apiSecret,
    symbol = "BTCINR",
    dryRun = true,
    closeOnLoss = false,
    placeNewOrder = false,
    side = "BUY",
    quantity = 0.001,
    maxOrderQuantity = 100,
    maxNotional = 100000,
    maxLeverage = 100,
    minTakerFeeRate = 0.0005,
    orderType = "MARKET",
    marginAsset = "INR",
    leverage = null,
    marginMode = null,
    strategyMode = "AUTO",
    emaFastPeriod = 9,
    emaSlowPeriod = 21,
    rsiPeriod = 14,
    emaDeadzonePct = 0.15,
    cooldownSeconds = 30.0,
    maxConsecutiveLosses = 3,
    intervalMinutes = 1.0,
    timeoutSeconds = 30,
    logLevel = "INFO",
    fapiBaseUrl = "https://api.niyam.exchange",
    apiBaseUrl = "https://api.niyam.exchange",
    stateFile = null,
  }) {
    const cleanKey = String(apiKey ?? "").trim();
    const cleanSecret = String(apiSecret ?? "").trim();
    if (!cleanKey || !cleanSecret) {
      throw new Error(
        "NIYAM_API_KEY and NIYAM_API_SECRET must be set in the environment or .env file."
      );
    }

    const validatedSymbol = validateSymbol(symbol, { allowNull: true });
    const validatedSide = String(side || "BUY").trim().toUpperCase();
    if (!VALID_SIDES.has(validatedSide)) {
      throw new Error(`Invalid SIDE: ${side} (expected BUY or SELL)`);
    }

    const validatedStrategy = String(strategyMode || "AUTO").trim().toUpperCase();
    if (!VALID_STRATEGY_MODES.has(validatedStrategy)) {
      throw new Error(`Invalid STRATEGY_MODE: ${strategyMode} (expected AUTO or FIXED)`);
    }

    const validatedOrderType = String(orderType || "MARKET").trim().toUpperCase();
    if (!VALID_ORDER_TYPES.has(validatedOrderType)) {
      throw new Error(`Invalid ORDER_TYPE: ${orderType} (expected MARKET or LIMIT)`);
    }

    const validatedMarginAsset = String(marginAsset || "INR").trim().toUpperCase();
    if (!ASSET_REGEX.test(validatedMarginAsset)) {
      throw new Error(`Invalid MARGIN_ASSET: ${marginAsset}`);
    }

    let validatedMarginMode = null;
    if (marginMode !== null && marginMode !== undefined && String(marginMode).trim() !== "") {
      validatedMarginMode = String(marginMode).trim().toUpperCase();
      if (!VALID_MARGIN_MODES.has(validatedMarginMode)) {
        throw new Error(`Invalid MARGIN_MODE: ${marginMode} (expected ISOLATED or CROSS)`);
      }
    }

    const validatedLogLevel = String(logLevel || "INFO").trim().toUpperCase();
    if (!VALID_LOG_LEVELS.has(validatedLogLevel)) {
      throw new Error(`Invalid LOG_LEVEL: ${logLevel}`);
    }

    const validatedMaxLeverage = parseStrictInt(maxLeverage, "MAX_LEVERAGE", { min: 1, max: 200 });
    let validatedLeverage = null;
    if (leverage !== null && leverage !== undefined && String(leverage).trim() !== "") {
      validatedLeverage = parseStrictInt(leverage, "LEVERAGE", {
        min: 1,
        max: validatedMaxLeverage,
      });
    }

    const validatedMaxQty = parseFiniteFloat(maxOrderQuantity, "MAX_ORDER_QUANTITY", {
      min: 0,
      exclusiveMin: true,
    });
    const validatedQty = parseFiniteFloat(quantity, "QUANTITY", {
      min: 0,
      max: validatedMaxQty,
      exclusiveMin: true,
    });

    const validatedMaxNotional =
      maxNotional === null || maxNotional === undefined || String(maxNotional).trim() === ""
        ? null
        : parseFiniteFloat(maxNotional, "MAX_NOTIONAL", { min: 0, exclusiveMin: true });

    const validatedMinTakerFeeRate = parseFiniteFloat(minTakerFeeRate, "MIN_TAKER_FEE_RATE", {
      min: 0,
      max: 0.05,
    });

    const validatedEmaFast = parseStrictInt(emaFastPeriod, "EMA_FAST_PERIOD", { min: 1, max: 500 });
    const validatedEmaSlow = parseStrictInt(emaSlowPeriod, "EMA_SLOW_PERIOD", { min: 2, max: 500 });
    if (validatedEmaFast >= validatedEmaSlow) {
      throw new Error(
        `EMA_FAST_PERIOD (${validatedEmaFast}) must be smaller than EMA_SLOW_PERIOD (${validatedEmaSlow}).`
      );
    }
    const validatedRsiPeriod = parseStrictInt(rsiPeriod, "RSI_PERIOD", { min: 2, max: 200 });
    const validatedDeadzone = parseFiniteFloat(emaDeadzonePct, "EMA_DEADZONE_PCT", {
      min: 0,
      max: 50,
    });
    const validatedCooldown = parseFiniteFloat(cooldownSeconds, "COOLDOWN_SECONDS", {
      min: 0,
      max: 86400,
    });
    const validatedMaxLosses = parseStrictInt(maxConsecutiveLosses, "MAX_CONSECUTIVE_LOSSES", {
      min: 1,
      max: 100,
    });
    const validatedInterval = parseFiniteFloat(intervalMinutes, "INTERVAL_MINUTES", {
      min: 1 / 60,
      max: 1440,
    });
    const validatedTimeout = parseFiniteFloat(timeoutSeconds, "TIMEOUT_SECONDS", {
      min: 1,
      max: 300,
    });

    const validatedFapiUrl = validateBaseUrl(fapiBaseUrl, "NIYAM_FAPI_BASE_URL");
    const validatedApiUrl = validateBaseUrl(apiBaseUrl, "NIYAM_API_BASE_URL");

    this.apiKey = cleanKey;
    this.#apiSecret = cleanSecret;
    this.symbol = validatedSymbol;
    this.dryRun = Boolean(dryRun);
    this.closeOnLoss = Boolean(closeOnLoss);
    this.placeNewOrder = Boolean(placeNewOrder);
    this.side = validatedSide;
    this.quantity = validatedQty;
    this.maxOrderQuantity = validatedMaxQty;
    this.maxNotional = validatedMaxNotional;
    this.maxLeverage = validatedMaxLeverage;
    this.minTakerFeeRate = validatedMinTakerFeeRate;
    this.orderType = validatedOrderType;
    this.marginAsset = validatedMarginAsset;
    this.leverage = validatedLeverage;
    this.marginMode = validatedMarginMode;
    this.strategyMode = validatedStrategy;
    this.emaFastPeriod = validatedEmaFast;
    this.emaSlowPeriod = validatedEmaSlow;
    this.rsiPeriod = validatedRsiPeriod;
    this.emaDeadzonePct = validatedDeadzone;
    this.cooldownSeconds = validatedCooldown;
    this.maxConsecutiveLosses = validatedMaxLosses;
    this.intervalMinutes = validatedInterval;
    this.timeoutSeconds = validatedTimeout;
    this.logLevel = validatedLogLevel;
    this.fapiBaseUrl = validatedFapiUrl;
    this.apiBaseUrl = validatedApiUrl;
    this.stateFile = stateFile ? path.resolve(String(stateFile)) : null;
    Object.freeze(this);
  }

  get apiSecret() {
    return this.#apiSecret;
  }

  toJSON() {
    return {
      ...this,
      apiKey: maskSecret(this.apiKey),
      apiSecret: "[REDACTED]",
    };
  }

  [Symbol.for("nodejs.util.inspect.custom")]() {
    return this.toJSON();
  }

  withOverrides(overrides = {}) {
    return new BotConfig({
      ...this,
      apiSecret: this.#apiSecret,
      ...overrides,
    });
  }

  static fromEnv({ envFile = null, env = process.env } = {}) {
    const resolvedEnvPath =
      envFile !== null ? path.resolve(envFile) : path.join(process.cwd(), ".env");
    // Load into an isolated copy so secrets from .env are not mutated into global process.env.
    const mergedEnv = { ...env };
    loadDotenv(resolvedEnvPath, mergedEnv);

    const apiKey = String(mergedEnv.NIYAM_API_KEY ?? "").trim();
    const apiSecret = String(mergedEnv.NIYAM_API_SECRET ?? "").trim();
    if (!apiKey || !apiSecret) {
      throw new Error(
        "NIYAM_API_KEY and NIYAM_API_SECRET must be set in the environment or .env file."
      );
    }

    const rawSymbol = String(mergedEnv.SYMBOL ?? "BTCINR").trim();
    const symbol = rawSymbol ? rawSymbol : null;

    const rawLeverage = String(mergedEnv.LEVERAGE ?? "").trim();
    const leverage = rawLeverage ? rawLeverage : null;

    const rawMarginMode = String(mergedEnv.MARGIN_MODE ?? "").trim();
    const marginMode = rawMarginMode ? rawMarginMode : null;

    const rawSide = String(mergedEnv.ORDER_SIDE || mergedEnv.SIDE || "BUY").trim();
    const strategyMode = String(mergedEnv.STRATEGY_MODE ?? "AUTO").trim() || "AUTO";

    const rawStateFile = mergedEnv.STATE_FILE;
    const stateFile =
      rawStateFile !== undefined
        ? String(rawStateFile).trim() || null
        : path.join(process.cwd(), ".niyam-bot-state.json");

    return new BotConfig({
      apiKey,
      apiSecret,
      symbol,
      dryRun: parseBool(mergedEnv.DRY_RUN, true, "DRY_RUN"),
      closeOnLoss: parseBool(mergedEnv.CLOSE_ON_LOSS, false, "CLOSE_ON_LOSS"),
      placeNewOrder: parseBool(mergedEnv.PLACE_NEW_ORDER, false, "PLACE_NEW_ORDER"),
      side: rawSide || "BUY",
      quantity: mergedEnv.QUANTITY ?? "0.001",
      maxOrderQuantity: mergedEnv.MAX_ORDER_QUANTITY ?? "100",
      maxNotional: mergedEnv.MAX_NOTIONAL !== undefined ? mergedEnv.MAX_NOTIONAL : "100000",
      maxLeverage: mergedEnv.MAX_LEVERAGE ?? "100",
      minTakerFeeRate: mergedEnv.MIN_TAKER_FEE_RATE ?? "0.0005",
      orderType: String(mergedEnv.ORDER_TYPE ?? "MARKET").trim() || "MARKET",
      marginAsset: String(mergedEnv.MARGIN_ASSET ?? "INR").trim() || "INR",
      leverage,
      marginMode,
      strategyMode,
      emaFastPeriod: mergedEnv.EMA_FAST_PERIOD ?? "9",
      emaSlowPeriod: mergedEnv.EMA_SLOW_PERIOD ?? "21",
      rsiPeriod: mergedEnv.RSI_PERIOD ?? "14",
      emaDeadzonePct: mergedEnv.EMA_DEADZONE_PCT ?? "0.15",
      cooldownSeconds: mergedEnv.COOLDOWN_SECONDS ?? "30",
      maxConsecutiveLosses: mergedEnv.MAX_CONSECUTIVE_LOSSES ?? "3",
      intervalMinutes: mergedEnv.INTERVAL_MINUTES ?? "1",
      timeoutSeconds: mergedEnv.TIMEOUT_SECONDS ?? "30",
      logLevel: String(mergedEnv.LOG_LEVEL ?? "INFO").trim() || "INFO",
      fapiBaseUrl: mergedEnv.NIYAM_FAPI_BASE_URL ?? "https://api.niyam.exchange",
      apiBaseUrl: mergedEnv.NIYAM_API_BASE_URL ?? "https://api.niyam.exchange",
      stateFile,
    });
  }
}
