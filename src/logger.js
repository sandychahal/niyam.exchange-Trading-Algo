/** Lightweight structured logger with log-injection and ANSI escape sanitization. */

const LEVELS = {
  DEBUG: 10,
  INFO: 20,
  WARNING: 30,
  ERROR: 40,
};

let globalLevel = LEVELS.INFO;

// Matches ANSI CSI/OSC escape sequences and ASCII control characters.
const ANSI_ESCAPE_REGEX = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
const CONTROL_CHAR_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/** Sanitize untrusted strings before writing to logs to prevent log forging & terminal injection. */
export function sanitizeLogMessage(message) {
  return String(message ?? "")
    .replace(ANSI_ESCAPE_REGEX, "")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(CONTROL_CHAR_REGEX, "");
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export function setLogLevel(levelName = "INFO") {
  const key = String(levelName || "INFO").toUpperCase();
  globalLevel = LEVELS[key] ?? LEVELS.INFO;
}

export function createLogger(name = "niyam_bot") {
  const safeName = sanitizeLogMessage(name);
  const emit = (levelName, message) => {
    const levelValue = LEVELS[levelName] ?? LEVELS.INFO;
    if (levelValue < globalLevel) {
      return;
    }
    const line = `${formatTimestamp()} | ${levelName.padEnd(7)} | ${safeName} | ${sanitizeLogMessage(message)}`;
    if (levelValue >= LEVELS.ERROR) {
      console.error(line);
    } else if (levelValue >= LEVELS.WARNING) {
      console.warn(line);
    } else {
      console.log(line);
    }
  };

  return {
    debug: (msg) => emit("DEBUG", msg),
    info: (msg) => emit("INFO", msg),
    warning: (msg) => emit("WARNING", msg),
    error: (msg) => emit("ERROR", msg),
  };
}
