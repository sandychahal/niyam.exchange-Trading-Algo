#!/usr/bin/env node
/** CLI entrypoint and scheduler loop for the Niyam Algo Trading Bot. */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { TradingBot } from "./bot.js";
import { NiyamAPIError } from "./client.js";
import { BotConfig } from "./config.js";
import { createLogger, setLogLevel } from "./logger.js";

const HELP_TEXT = `Usage: niyam-bot [options]

Niyam Algo Trading Bot (Node.js port).

Options:
  --env-file <path>           Path to .env file (defaults to ./.env if present)
  --once                      Run a single workflow cycle and exit
  --interval-minutes <num>    Override scheduler interval in minutes (default 1)
  --interval-seconds <num>    Override scheduler interval in seconds (takes precedence)
  --exit-on-close             Stop scheduler once a position is closed or flat
  --close-on-loss             Also close when |unrealized_pnl| > 2 * fees
  --strategy-mode <AUTO|FIXED> Direction mode: AUTO uses DirectionSelector, FIXED uses SIDE
  --symbol <SYMBOL>           Override trading symbol filter (pass "" for all symbols)
  --live                      Disable dry-run mode (allows live orders and closes)
  --dry-run                   Force dry-run mode (never place, modify, or close orders)
  --place-new-order           Place a new order before checking open positions
  --log-level <LEVEL>         Log verbosity: DEBUG, INFO, WARNING, ERROR
  -h, --help                  Show this help message
`;

function sleepWithAbort(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      "env-file": { type: "string" },
      once: { type: "boolean", default: false },
      "interval-minutes": { type: "string" },
      "interval-seconds": { type: "string" },
      "exit-on-close": { type: "boolean", default: false },
      "close-on-loss": { type: "boolean", default: false },
      "strategy-mode": { type: "string" },
      symbol: { type: "string" },
      live: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "place-new-order": { type: "boolean", default: false },
      "log-level": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.live && values["dry-run"]) {
    throw new Error("Cannot pass both --live and --dry-run.");
  }

  if (values["strategy-mode"] !== undefined) {
    const mode = values["strategy-mode"].toUpperCase();
    if (mode !== "AUTO" && mode !== "FIXED") {
      throw new Error(`Invalid --strategy-mode: ${values["strategy-mode"]} (choose AUTO or FIXED)`);
    }
    values["strategy-mode"] = mode;
  }

  if (values["log-level"] !== undefined) {
    const lvl = values["log-level"].toUpperCase();
    if (!["DEBUG", "INFO", "WARNING", "ERROR"].includes(lvl)) {
      throw new Error(`Invalid --log-level: ${values["log-level"]}`);
    }
    values["log-level"] = lvl;
  }

  for (const numFlag of ["interval-minutes", "interval-seconds"]) {
    if (values[numFlag] !== undefined) {
      const parsed = Number.parseFloat(values[numFlag]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --${numFlag}: ${values[numFlag]}`);
      }
      values[numFlag] = parsed;
    }
  }

  return values;
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    console.error(`Argument error: ${err instanceof Error ? err.message : String(err)}`);
    console.error("Run with --help for usage.");
    return 2;
  }

  if (args.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  let config;
  try {
    config = BotConfig.fromEnv({ envFile: args["env-file"] ?? null });
  } catch (err) {
    console.error(`Configuration error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const overrides = {};
  if (args["interval-seconds"] !== undefined) {
    overrides.intervalMinutes = args["interval-seconds"] / 60.0;
  } else if (args["interval-minutes"] !== undefined) {
    overrides.intervalMinutes = args["interval-minutes"];
  }
  if (args.symbol !== undefined) {
    overrides.symbol = args.symbol || null;
  }
  if (args.live) {
    overrides.dryRun = false;
  }
  if (args["dry-run"]) {
    overrides.dryRun = true;
  }
  if (args["place-new-order"]) {
    overrides.placeNewOrder = true;
  }
  if (args["close-on-loss"]) {
    overrides.closeOnLoss = true;
  }
  if (args["strategy-mode"] !== undefined) {
    overrides.strategyMode = args["strategy-mode"];
  }
  if (args["log-level"] !== undefined) {
    overrides.logLevel = args["log-level"];
  }

  if (Object.keys(overrides).length > 0) {
    config = config.withOverrides(overrides);
  }

  setLogLevel(config.logLevel);
  const logger = createLogger("niyam_bot");

  logger.info(
    `Starting Niyam Algo Trading Bot | symbol=${config.symbol || "ALL"} | dry_run=${config.dryRun} | ` +
      `place_new_order=${config.placeNewOrder} | strategy=${config.strategyMode} | interval=${config.intervalMinutes.toFixed(2)}m`
  );

  const bot = new TradingBot(config);

  if (args.once) {
    try {
      await bot.runCycle();
      return 0;
    } catch (err) {
      if (err instanceof NiyamAPIError) {
        logger.error(`API error during cycle: ${err.message}`);
      } else {
        logger.error(`Unexpected error during cycle: ${err instanceof Error ? err.stack || err.message : String(err)}`);
      }
      return 1;
    }
  }

  const stopController = new AbortController();
  const handleSignal = (sig) => {
    logger.info(`Received signal ${sig}; shutting down cleanly...`);
    stopController.abort();
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  const computedIntervalMs = Math.max(1.0, config.intervalMinutes * 60.0) * 1000;
  if (!Number.isFinite(computedIntervalMs) || computedIntervalMs < 1000) {
    logger.error(`Invalid scheduler interval computed: ${computedIntervalMs}`);
    return 2;
  }
  const intervalMs = computedIntervalMs;
  let cycleNum = 0;

  try {
    while (!stopController.signal.aborted) {
      cycleNum += 1;
      logger.info(`--- Cycle #${cycleNum} ---`);
      try {
        const result = await bot.runCycle();
        if (
          args["exit-on-close"] &&
          (result.noPositions || result.decisions.some((d) => d.action === "CLOSED"))
        ) {
          logger.info("Exit condition reached (--exit-on-close); stopping.");
          break;
        }
      } catch (err) {
        if (err instanceof NiyamAPIError) {
          logger.error(`API error during cycle #${cycleNum}: ${err.message}`);
        } else {
          logger.error(
            `Unexpected error during cycle #${cycleNum}: ${err instanceof Error ? err.stack || err.message : String(err)}`
          );
        }
      }

      const aborted = await sleepWithAbort(intervalMs, stopController.signal);
      if (aborted) {
        break;
      }
    }
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }

  logger.info("Bot stopped.");
  return 0;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().then((code) => {
    process.exitCode = code;
  });
}
