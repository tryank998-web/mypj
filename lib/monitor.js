import fs from "node:fs";
import path from "node:path";

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
};

function shortProxy(proxy) {
  if (proxy === "direct") return "direct";
  return proxy.replace(/^https?:\/\//i, "");
}

function statusColor(status) {
  if (typeof status !== "number") return ANSI.red;
  if (status >= 200 && status < 300) return ANSI.green;
  if (status === 429) return ANSI.yellow;
  return ANSI.red;
}

function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function localTimeStr(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export class Monitor {
  constructor(maxLogs = 200, logsDir = path.resolve(process.cwd(), "logs")) {
    this.maxLogs = maxLogs;
    this.logsDir = logsDir;
    this.logs = [];
    this.sseClients = new Set();
    this.startedAt = new Date().toISOString();

    this._ensureLogsDir();
    this._loadRecentFromDisk();
  }

  _ensureLogsDir() {
    try {
      fs.mkdirSync(this.logsDir, { recursive: true });
    } catch (err) {
      console.warn(`[monitor] Could not create logs directory: ${err.message}`);
    }
  }

  _loadRecentFromDisk() {
    try {
      if (!fs.existsSync(this.logsDir)) return;
      const files = fs
        .readdirSync(this.logsDir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .reverse();

      const loaded = [];
      for (const file of files) {
        const lines = fs
          .readFileSync(path.join(this.logsDir, file), "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .reverse();
        for (const line of lines) {
          try {
            loaded.push(JSON.parse(line));
            if (loaded.length >= this.maxLogs) break;
          } catch {
            // ignore malformed line
          }
        }
        if (loaded.length >= this.maxLogs) break;
      }
      this.logs = loaded;
    } catch (err) {
      console.warn(`[monitor] Could not reload previous logs: ${err.message}`);
    }
  }

  _appendFiles(plainLine, entry) {
    try {
      this._ensureLogsDir();
      const dateKey = localDateKey(new Date(entry.timestamp));
      const logPath = path.join(this.logsDir, `${dateKey}.log`);
      const jsonlPath = path.join(this.logsDir, `${dateKey}.jsonl`);
      fs.appendFileSync(logPath, plainLine + "\n", "utf8");
      fs.appendFileSync(jsonlPath, JSON.stringify(entry) + "\n", "utf8");
    } catch (err) {
      console.warn(`[monitor] Failed to write log file: ${err.message}`);
    }
  }

  addSseClient(res) {
    this.sseClients.add(res);
    res.on("close", () => {
      this.sseClients.delete(res);
    });
  }

  broadcast(eventName, data) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  logRequest(entry) {
    this.logs.unshift(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.length = this.maxLogs;
    }

    const now = new Date(entry.timestamp);
    const dateStr = localDateKey(now);
    const timeStr = localTimeStr(now);
    const col = statusColor(entry.finalStatus);

    const coloredChain = entry.attempts
      .map((a) => {
        const ac = statusColor(a.status);
        return `${shortProxy(a.proxy)}/${a.accountLabel}@${a.location}→${ac}${a.status}${ANSI.reset}(${a.latencyMs}ms)`;
      })
      .join(" -> ");

    const plainChain = entry.attempts
      .map(
        (a) =>
          `${shortProxy(a.proxy)}/${a.accountLabel}@${a.location}->${a.status}(${a.latencyMs}ms)`
      )
      .join(" -> ");

    console.log(
      `${ANSI.dim}[${timeStr}]${ANSI.reset} ` +
        `${ANSI.cyan}${entry.model}:${entry.method}${ANSI.reset} ` +
        `${col}${entry.finalStatus}${ANSI.reset} ` +
        `${ANSI.dim}(${entry.totalLatencyMs}ms, 시도 ${entry.attempts.length}회)${ANSI.reset} ` +
        `| ${coloredChain}`
    );

    const plainLine = `[${dateStr} ${timeStr}] ${entry.model}:${entry.method} ${entry.finalStatus} (${entry.totalLatencyMs}ms, 시도 ${entry.attempts.length}회) | ${plainChain}`;
    this._appendFiles(plainLine, entry);

    this.broadcast("request", entry);
  }

  logInfo(message) {
    const now = new Date();
    const dateStr = localDateKey(now);
    const timeStr = localTimeStr(now);
    console.log(`${ANSI.dim}[${timeStr}]${ANSI.reset} ${ANSI.magenta}[INFO]${ANSI.reset} ${message}`);
    try {
      this._ensureLogsDir();
      fs.appendFileSync(
        path.join(this.logsDir, `${dateStr}.log`),
        `[${dateStr} ${timeStr}] [INFO] ${message}\n`,
        "utf8"
      );
    } catch {
      // ignore
    }
  }
}
