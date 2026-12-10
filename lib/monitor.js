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

export class Monitor {
  constructor(maxLogs = 200) {
    this.maxLogs = maxLogs;
    this.logs = [];
    this.sseClients = new Set();
    this.startedAt = new Date().toISOString();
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

    // Console output
    const ts = entry.timestamp.slice(11, 19);
    const col = statusColor(entry.finalStatus);
    const chain = entry.attempts
      .map((a) => {
        const ac = statusColor(a.status);
        return `${shortProxy(a.proxy)}/${a.accountLabel}@${a.location}→${ac}${a.status}${ANSI.reset}(${a.latencyMs}ms)`;
      })
      .join(" -> ");

    console.log(
      `${ANSI.dim}[${ts}]${ANSI.reset} ` +
        `${ANSI.cyan}${entry.model}:${entry.method}${ANSI.reset} ` +
        `${col}${entry.finalStatus}${ANSI.reset} ` +
        `${ANSI.dim}(${entry.totalLatencyMs}ms, 시도 ${entry.attempts.length}회)${ANSI.reset} ` +
        `| ${chain}`
    );

    this.broadcast("request", entry);
  }

  logInfo(message) {
    const ts = new Date().toISOString().slice(11, 19);
    console.log(`${ANSI.dim}[${ts}]${ANSI.reset} ${ANSI.magenta}[INFO]${ANSI.reset} ${message}`);
  }
}
