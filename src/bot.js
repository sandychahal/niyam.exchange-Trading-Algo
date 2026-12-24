/** Core trading workflow engine for the Niyam Algo Trading Bot. */

import fs from "node:fs";
import path from "node:path";

import { MarketSnapshot, NiyamClient } from "./client.js";
import { createLogger } from "./logger.js";
import { DirectionSelector } from "./strategy.js";

export class PositionDecision {
  constructor({
    positionId,
    contractPair,
    positionType,
    markPrice,
    profit,
    feesPaidSoFar,
    feeThreshold,
    shouldClose,
    action, // "HOLD" | "DRY_RUN_CLOSE" | "CLOSED"
    closeOrderResponse = null,
    position = {},
  }) {
    this.positionId = positionId;
    this.contractPair = contractPair;
    this.positionType = positionType;
    this.markPrice = markPrice;
    this.profit = profit;
    this.feesPaidSoFar = feesPaidSoFar;
    this.feeThreshold = feeThreshold;
    this.shouldClose = shouldClose;
    this.action = action;
    this.closeOrderResponse = closeOrderResponse;
    this.position = position;
  }
}

export class CycleResult {
  constructor({
    newOrderResponse = null,
    dryRunOrder = null,
    noPositions = false,
    decisions = [],
    signal = null,
  } = {}) {
    this.newOrderResponse = newOrderResponse;
    this.dryRunOrder = dryRunOrder;
    this.noPositions = noPositions;
    this.decisions = decisions;
    this.signal = signal;
  }
}

/** Executes the Niyam Algo Trading Bot workflow cycle. */
export class TradingBot {
  constructor(
    config,
    {
      client = null,
      selector = null,
      clock = () => Date.now() / 1000.0,
      logger = createLogger("niyam_bot.bot"),
    } = {}
  ) {
    this.config = config;
    this.client =
      client ||
      new NiyamClient({
        apiKey: config.apiKey,
        apiSecret: config.apiSecret,
        fapiBaseUrl: config.fapiBaseUrl,
        apiBaseUrl: config.apiBaseUrl,
        timeout: config.timeoutSeconds,
        logger,
      });
    this.selector =
      selector ||
      new DirectionSelector({
        fastPeriod: config.emaFastPeriod,
        slowPeriod: config.emaSlowPeriod,
        rsiPeriod: config.rsiPeriod,
        deadzonePct: config.emaDeadzonePct,
      });
    this._clock = clock;
    this._logger = logger;
    this.lastCloseTs = null;
    this.lastOrderAttemptTs = null;
    this.consecutiveLosses = 0;

    this._loadState();
  }

  _loadState() {
    if (!this.config.stateFile) {
      return;
    }
    try {
      if (!fs.existsSync(this.config.stateFile)) {
        return;
      }
      const raw = fs.readFileSync(this.config.stateFile, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (Number.isFinite(parsed.lastCloseTs)) {
          this.lastCloseTs = parsed.lastCloseTs;
        }
        if (Number.isFinite(parsed.lastOrderAttemptTs)) {
          this.lastOrderAttemptTs = parsed.lastOrderAttemptTs;
        }
        if (Number.isInteger(parsed.consecutiveLosses) && parsed.consecutiveLosses >= 0) {
          this.consecutiveLosses = parsed.consecutiveLosses;
        }
      }
    } catch (err) {
      this._logger.warning(
        `[STATE] Failed to load risk state from ${this.config.stateFile}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  _saveState() {
    if (!this.config.stateFile) {
      return;
    }
    try {
      const dir = path.dirname(this.config.stateFile);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmpPath = `${this.config.stateFile}.tmp`;
      const payload = JSON.stringify({
        lastCloseTs: this.lastCloseTs,
        lastOrderAttemptTs: this.lastOrderAttemptTs,
        consecutiveLosses: this.consecutiveLosses,
        updatedAt: new Date().toISOString(),
      });
      fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmpPath, this.config.stateFile);
    } catch (err) {
      this._logger.warning(
        `[STATE] Failed to persist risk state to ${this.config.stateFile}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /** Evaluate an open position's PnL vs. 2x fees and act (HOLD / DRY_RUN_CLOSE / CLOSED). */
  async evaluatePosition(position) {
    const contractPair = String(position?.contractPair || "").trim();
    const positionId = position?.positionId;
    const rawPosType = position?.positionType ?? null;
    const positionType = rawPosType ? String(rawPosType).trim().toUpperCase() : null;

    // Fail closed if positionType is invalid or missing
    if (positionType !== "LONG" && positionType !== "SHORT") {
      this._logger.error(
        `[HOLD:INVALID_POSITION] pair=${contractPair} id=${positionId} invalid positionType=${JSON.stringify(rawPosType)}`
      );
      return new PositionDecision({
        positionId,
        contractPair,
        positionType,
        markPrice: null,
        profit: 0,
        feesPaidSoFar: 0,
        feeThreshold: 0,
        shouldClose: false,
        action: "HOLD",
        position,
      });
    }

    // Fail closed if base quantity is missing or non-positive (never fall back to INR positionAmount)
    const qty = Number(position.quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      this._logger.error(
        `[HOLD:INVALID_QTY] pair=${contractPair} id=${positionId} missing or invalid base quantity=${JSON.stringify(position.quantity)}`
      );
      return new PositionDecision({
        positionId,
        contractPair,
        positionType,
        markPrice: null,
        profit: 0,
        feesPaidSoFar: 0,
        feeThreshold: 0,
        shouldClose: false,
        action: "HOLD",
        position,
      });
    }

    // 1. Current market price (public, unsigned)
    const rawMarkPrice = await this.client.getMarkPrice(contractPair);
    const markPrice = rawMarkPrice !== null && rawMarkPrice !== undefined ? Number(rawMarkPrice) : null;
    const entry = Number(position.entryPrice);

    // Fail closed if live mark price or entry price is unavailable/invalid (never close blindly)
    if (
      markPrice === null ||
      !Number.isFinite(markPrice) ||
      markPrice <= 0 ||
      !Number.isFinite(entry) ||
      entry <= 0
    ) {
      this._logger.warning(
        `[HOLD:NO_PRICE] pair=${contractPair} id=${positionId} type=${positionType} mark=${rawMarkPrice} entry=${position.entryPrice}; skipping close evaluation`
      );
      return new PositionDecision({
        positionId,
        contractPair,
        positionType,
        markPrice,
        profit: 0,
        feesPaidSoFar: 0,
        feeThreshold: 0,
        shouldClose: false,
        action: "HOLD",
        position,
      });
    }

    // 2. Unrealized PnL calculation
    const direction = positionType === "SHORT" ? -1 : 1;
    const unrealizedPnl = direction * (markPrice - entry) * qty;

    // 3. Fees paid so far for this position (signed)
    const trades = await this.client.getTradeHistory({ symbol: contractPair });
    const relevant = trades.filter(
      (trade) => trade && (!positionId || trade.positionId === positionId)
    );
    const recordedFees = relevant.reduce((sum, trade) => {
      const fee = Number(trade.fee || 0);
      return Number.isFinite(fee) ? sum + Math.abs(fee) : sum;
    }, 0.0);

    // Prevent zero-fee threshold collapse if trade history misses entry fills
    const minFeeFloor = entry * qty * (this.config.minTakerFeeRate ?? 0.0005);
    const effectiveFee = recordedFees > 0 ? recordedFees : minFeeFloor;
    if (!Number.isFinite(effectiveFee) || effectiveFee <= 0) {
      this._logger.warning(
        `[HOLD:NO_FEE_DATA] pair=${contractPair} id=${positionId} recordedFees=${recordedFees}; refusing zero-threshold close`
      );
      return new PositionDecision({
        positionId,
        contractPair,
        positionType,
        markPrice,
        profit: unrealizedPnl,
        feesPaidSoFar: recordedFees,
        feeThreshold: 0,
        shouldClose: false,
        action: "HOLD",
        position,
      });
    }

    const feeThreshold = 2.0 * effectiveFee;
    const shouldClose = this.config.closeOnLoss
      ? Math.abs(unrealizedPnl) > feeThreshold
      : unrealizedPnl > feeThreshold;

    // 4. Branch: Profit > 2x Fees?
    if (!shouldClose) {
      this._logger.info(
        `[HOLD] pair=${contractPair} id=${positionId} type=${positionType} mark=${markPrice} ` +
          `pnl=${unrealizedPnl.toFixed(6)} fees=${effectiveFee.toFixed(6)} threshold=${feeThreshold.toFixed(6)}`
      );
      return new PositionDecision({
        positionId,
        contractPair,
        positionType,
        markPrice,
        profit: unrealizedPnl,
        feesPaidSoFar: effectiveFee,
        feeThreshold,
        shouldClose: false,
        action: "HOLD",
        position,
      });
    }

    // 5. Branch: Dry Run?
    if (this.config.dryRun) {
      this._logger.info(
        `[DRY RUN] Would close pair=${contractPair} id=${positionId} type=${positionType} mark=${markPrice} ` +
          `pnl=${unrealizedPnl.toFixed(6)} > threshold=${feeThreshold.toFixed(6)} (fees=${effectiveFee.toFixed(6)})`
      );
      return new PositionDecision({
        positionId,
        contractPair,
        positionType,
        markPrice,
        profit: unrealizedPnl,
        feesPaidSoFar: effectiveFee,
        feeThreshold,
        shouldClose: true,
        action: "DRY_RUN_CLOSE",
        position,
      });
    }

    // 6. Close Position (live)
    const reason = unrealizedPnl < 0 ? "STOP_LOSS" : "TAKE_PROFIT";
    this._logger.warning(
      `[CLOSING:${reason}] Closing position pair=${contractPair} id=${positionId} type=${positionType} ` +
        `pnl=${unrealizedPnl.toFixed(6)} threshold=+/-${feeThreshold.toFixed(6)}`
    );
    const closeResp = await this.client.closePosition({
      ...position,
      contractPair,
      positionType,
      quantity: qty,
    });
    this._logger.info(
      `[CLOSED] pair=${contractPair} id=${positionId} response=${JSON.stringify(closeResp)}`
    );
    this.lastCloseTs = this._clock();
    if (unrealizedPnl <= feeThreshold) {
      this.consecutiveLosses += 1;
    } else {
      this.consecutiveLosses = 0;
    }
    this._saveState();
    return new PositionDecision({
      positionId,
      contractPair,
      positionType,
      markPrice,
      profit: unrealizedPnl,
      feesPaidSoFar: effectiveFee,
      feeThreshold,
      shouldClose: true,
      action: "CLOSED",
      closeOrderResponse: closeResp,
      position,
    });
  }

  async _fetchSnapshot(symbol) {
    if (!symbol) {
      return new MarketSnapshot();
    }
    if (typeof this.client.getMarketSnapshot !== "function") {
      return new MarketSnapshot();
    }
    const raw = await this.client.getMarketSnapshot(symbol);
    if (raw instanceof MarketSnapshot) {
      return raw;
    }
    return new MarketSnapshot();
  }

  /** Run one complete pass of the workflow. */
  async runCycle() {
    const result = new CycleResult();

    // Step 0: Feed rolling ticker buffer for autonomous direction selection
    const snapshot = await this._fetchSnapshot(this.config.symbol);
    if (snapshot.markPrice !== null && snapshot.markPrice !== undefined) {
      this.selector.updatePrice(snapshot.markPrice);
    }

    // Step 1: Check existing open positions first (Single Position Rule)
    let positions = await this.client.getOpenPositions({ symbol: this.config.symbol });

    // Step 2: Place New Order? (only when flat and risk guards allow)
    if (this.config.placeNewOrder) {
      if (!this.config.symbol) {
        throw new Error("SYMBOL must be set when PLACE_NEW_ORDER is enabled.");
      }

      const nowTs = this._clock();
      if (positions.length > 0) {
        this._logger.info(
          `[SKIP ENTRY] Single position rule: ${positions.length} open position(s) already exist for ${this.config.symbol}`
        );
      } else if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) {
        this._logger.warning(
          `[CIRCUIT BREAKER] Halting new entries: consecutive_losses=${this.consecutiveLosses} >= max=${this.config.maxConsecutiveLosses}`
        );
      } else if (
        this.lastCloseTs !== null &&
        nowTs - this.lastCloseTs < this.config.cooldownSeconds
      ) {
        const remaining = this.config.cooldownSeconds - (nowTs - this.lastCloseTs);
        this._logger.info(
          `[COOLDOWN] Waiting ${remaining.toFixed(1)}s before allowing a new entry`
        );
      } else if (
        this.lastOrderAttemptTs !== null &&
        nowTs - this.lastOrderAttemptTs < this.config.cooldownSeconds
      ) {
        const remaining = this.config.cooldownSeconds - (nowTs - this.lastOrderAttemptTs);
        this._logger.warning(
          `[DEDUP GUARD] Recent order submission ${remaining.toFixed(1)}s ago; waiting before retrying entry`
        );
      } else {
        let entrySide = null;
        if (String(this.config.strategyMode).toUpperCase() === "AUTO") {
          const signal = this.selector.evaluate({
            high24h: snapshot.high24h,
            low24h: snapshot.low24h,
            fundingRate: snapshot.fundingRate,
          });
          result.signal = signal;
          this._logger.info(
            `[SIGNAL] side=${signal.side} long=${signal.longScore}/5 short=${signal.shortScore}/5 | ${signal.reason}`
          );
          entrySide = signal.side === "BUY" || signal.side === "SELL" ? signal.side : null;
        } else {
          entrySide = this.config.side;
        }

        if (entrySide === "BUY" || entrySide === "SELL") {
          const estNotional =
            snapshot.markPrice !== null && Number.isFinite(snapshot.markPrice)
              ? snapshot.markPrice * this.config.quantity
              : null;

          if (
            this.config.maxNotional !== null &&
            estNotional !== null &&
            estNotional > this.config.maxNotional
          ) {
            this._logger.error(
              `[RISK GUARD] Estimated order notional ${estNotional.toFixed(2)} exceeds MAX_NOTIONAL=${this.config.maxNotional}; blocking entry`
            );
          } else if (this.config.dryRun) {
            this._logger.info(
              `[DRY RUN] Would place ${entrySide} ${this.config.orderType} order for ${this.config.symbol} ` +
                `qty=${this.config.quantity} leverage=${this.config.leverage ?? "unchanged"}`
            );
            result.dryRunOrder = {
              symbol: this.config.symbol,
              side: entrySide,
              quantity: this.config.quantity,
              orderType: this.config.orderType,
              marginAsset: this.config.marginAsset,
              leverage: this.config.leverage,
              marginMode: this.config.marginMode,
            };
          } else {
            // Persist attempt timestamp before submission to prevent duplicate entries after timeouts
            this.lastOrderAttemptTs = this._clock();
            this._saveState();

            if (this.config.leverage !== null || this.config.marginMode !== null) {
              this._logger.info(
                `[PREFERENCE] Updating ${this.config.symbol} leverage=${this.config.leverage} margin_mode=${this.config.marginMode}`
              );
              const prefResp = await this.client.updatePreference({
                contractName: this.config.symbol,
                leverage: this.config.leverage,
                marginMode: this.config.marginMode,
              });
              this._logger.info(`[PREFERENCE] Response: ${JSON.stringify(prefResp)}`);
            }
            this._logger.info(
              `[NEW ORDER] Placing ${entrySide} ${this.config.orderType} order for ${this.config.symbol} qty=${this.config.quantity}`
            );
            result.newOrderResponse = await this.client.placeOrder({
              symbol: this.config.symbol,
              side: entrySide,
              quantity: this.config.quantity,
              orderType: this.config.orderType,
              marginAsset: this.config.marginAsset,
            });
            this._logger.info(`[NEW ORDER] Response: ${JSON.stringify(result.newOrderResponse)}`);
            positions = await this.client.getOpenPositions({ symbol: this.config.symbol });
          }
        }
      }
    }

    if (positions.length === 0) {
      result.noPositions = true;
      this._logger.info(
        `[NO POSITIONS] No open positions found for symbol=${this.config.symbol || "ALL"}`
      );
      return result;
    }

    this._logger.info(
      `[OPEN POSITIONS] Found ${positions.length} position(s) for symbol=${this.config.symbol || "ALL"}`
    );

    // Step 3: Evaluate each open position
    for (const position of positions) {
      const decision = await this.evaluatePosition(position);
      result.decisions.push(decision);
    }

    return result;
  }
}
