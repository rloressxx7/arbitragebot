import fs from "node:fs";
import path from "node:path";

type Level = "debug" | "info" | "warn" | "error";

const COLORS: Record<Level, string> = {
  debug: "\x1b[90m",
  info: "\x1b[36m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
};
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";

let logFile: string | undefined;

export function initLogger(file?: string) {
  logFile = file;
  if (file) {
    const dir = path.dirname(file);
    if (dir && dir !== ".") fs.mkdirSync(dir, { recursive: true });
  }
}

function stamp() {
  return new Date().toISOString().replace("T", " ").slice(0, 23);
}

function write(level: Level, msg: string, extra?: unknown) {
  const line =
    extra === undefined
      ? `${stamp()} [${level.toUpperCase()}] ${msg}`
      : `${stamp()} [${level.toUpperCase()}] ${msg} ${safeJson(extra)}`;
  const color = COLORS[level];
  // eslint-disable-next-line no-console
  console.log(`${color}${BOLD}${level.toUpperCase().padEnd(5)}${RESET} ${msg}`);
  if (extra !== undefined) {
    // eslint-disable-next-line no-console
    console.log(`${color}      ${safeJson(extra)}${RESET}`);
  }
  if (logFile) {
    fs.appendFileSync(logFile, line + "\n");
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, val) =>
      typeof val === "bigint" ? val.toString() : val,
    );
  } catch {
    return String(v);
  }
}

export const log = {
  debug: (m: string, e?: unknown) => write("debug", m, e),
  info: (m: string, e?: unknown) => write("info", m, e),
  warn: (m: string, e?: unknown) => write("warn", m, e),
  error: (m: string, e?: unknown) => write("error", m, e),
  profit: (m: string) => {
    // eslint-disable-next-line no-console
    console.log(`\x1b[32m\x1b[1mPROFIT\x1b[0m ${m}`);
    if (logFile) fs.appendFileSync(logFile, `${stamp()} [PROFIT] ${m}\n`);
  },
};
