import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { loadEnvFile, parseLocations, parseProxyList } from "./lib/env.js";
import {
  getAccessToken,
  getTokenCacheStatus,
  invalidateToken,
  loadAccounts,
} from "./lib/auth.js";
import { StateStore } from "./lib/state.js";
import { Monitor } from "./lib/monitor.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnvFile(path.join(__dirname, ".env"));

const DEFAULT_LOCATIONS = "global";
const RETRY_STATUS = [401, 403, 404, 429, 500, 502, 503, 504];
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8787);
const PROXY_KEY = process.env.PROXY_KEY || "";
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS ?? 0);
const MAX_PROXIES_PER_COMBO = Number(process.env.MAX_PROXIES_PER_COMBO ?? 10);
const PROXY_COOLDOWN_SEC = Number(process.env.PROXY_COOLDOWN_SEC ?? 45);
const PROXY_MAX_COOLDOWN_SEC = Number(process.env.PROXY_MAX_COOLDOWN_SEC ?? 1800);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 120000);

let locations = parseLocations(process.env.LOCATIONS, DEFAULT_LOCATIONS);
let proxies = parseProxyList(process.env.PROXIES || "proxy43.wsock77.workers.dev");
let accounts = loadAccounts(process.env, path.join(__dirname, "accounts"));

const state = new StateStore(path.join(__dirname, "state.json"), {
  cooldownSec: PROXY_COOLDOWN_SEC,
  maxCooldownSec: PROXY_MAX_COOLDOWN_SEC,
});
const logsDir = path.join(__dirname, "logs");
const monitor = new Monitor(200, logsDir);
const dashboardHtmlPath = path.join(__dirname, "public", "index.html");

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "*",
  };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(),
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    ...corsHeaders(),
  });
  res.end(text);
}

function hasKey(req, url, key) {
  const auth = req.headers["authorization"] || "";
  const bearer = auth.replace(/^Bearer\s+/i, "");
  return [
    req.headers["x-proxy-key"],
    req.headers["x-goog-api-key"],
    url.searchParams.get("key"),
    bearer,
  ].includes(key);
}

function buildTargetUrl(proxy, sa, loc, apiVer, model, method, qs) {
  const pathPart = `/${apiVer}/projects/${sa.project_id}/locations/${loc}/publishers/google/models/${model}:${method}${qs}`;
  if (proxy === "direct") {
    const host =
      loc === "global"
        ? "aiplatform.googleapis.com"
        : ["us", "eu"].includes(loc)
          ? `aiplatform.${loc}.rep.googleapis.com`
          : `${loc}-aiplatform.googleapis.com`;
    return `https://${host}${pathPart}`;
  }
  return `${proxy}${pathPart}`;
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function buildStatusSnapshot() {
  const totals = state.totals;
  const successRate =
    totals.requests > 0
      ? Number(((totals.success / totals.requests) * 100).toFixed(1))
      : null;
  const avgLatencyMs =
    totals.requests > 0
      ? Math.round(totals.totalLatencyMs / totals.requests)
      : null;

  return {
    startedAt: monitor.startedAt,
    config: {
      host: HOST,
      port: PORT,
      locations,
      proxies,
      maxAttempts: MAX_ATTEMPTS,
      maxProxiesPerCombo: MAX_ATTEMPTS === 0 ? MAX_PROXIES_PER_COMBO : 0,
      proxyCooldownSec: PROXY_COOLDOWN_SEC,
      proxyMaxCooldownSec: PROXY_MAX_COOLDOWN_SEC,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      retryStatus: RETRY_STATUS,
      hasProxyKey: Boolean(PROXY_KEY),
    },
    lastKey: state.lastKey,
    totals: {
      ...totals,
      successRate,
      avgLatencyMs,
    },
    proxyRanking: state.getProxySummary(proxies),
    accounts: getTokenCacheStatus(accounts),
    comboStats: state.comboStats,
    recentLogs: monitor.logs,
  };
}

async function handleDashboardRoutes(req, res, url) {
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/ui")) {
    if (!fs.existsSync(dashboardHtmlPath)) {
      sendText(res, 404, "Dashboard UI not found");
      return true;
    }
    const html = fs.readFileSync(dashboardHtmlPath, "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/status") {
    sendJson(res, 200, buildStatusSnapshot());
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      ...corsHeaders(),
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(buildStatusSnapshot())}\n\n`);
    monitor.addSseClient(res);
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/reset") {
    state.resetStats();
    monitor.logs = [];
    const snap = buildStatusSnapshot();
    monitor.broadcast("snapshot", snap);
    monitor.logInfo("통계 및 로그를 초기화했습니다.");
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/reload") {
    accounts = loadAccounts(process.env, path.join(__dirname, "accounts"));
    const snap = buildStatusSnapshot();
    monitor.broadcast("snapshot", snap);
    monitor.logInfo(`서비스 계정 다시 로드 완료 (${accounts.length}개)`);
    sendJson(res, 200, { ok: true, accountCount: accounts.length });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/proxies/toggle") {
    const rawBody = await readRequestBody(req);
    let parsed;
    try {
      parsed = JSON.parse(rawBody.toString("utf8") || "{}");
    } catch {
      sendJson(res, 400, { ok: false, error: "Invalid JSON" });
      return true;
    }
    const targetProxy = parsed?.proxy;
    if (!targetProxy || !proxies.includes(targetProxy)) {
      sendJson(res, 404, { ok: false, error: "Proxy not found" });
      return true;
    }
    const disabled = state.toggleProxyDisabled(targetProxy);
    const snap = buildStatusSnapshot();
    monitor.broadcast("snapshot", snap);
    monitor.logInfo(
      `프록시 ${disabled ? "수동 제외" : "복구"}: ${targetProxy}`
    );
    sendJson(res, 200, { ok: true, proxy: targetProxy, disabled });
    return true;
  }

  return false;
}

async function handleProxyRequest(req, res, url) {
  if (!PROXY_KEY) {
    return sendText(res, 500, "PROXY_KEY not set");
  }

  let parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === PROXY_KEY) {
    parts = parts.slice(1);
  } else if (!hasKey(req, url, PROXY_KEY)) {
    return sendText(res, 401, "Unauthorized");
  }

  const normalizedPath = "/" + parts.join("/");
  const gm = normalizedPath.match(/\/models\/([^/:]+):([A-Za-z]+)$/);
  if (!gm) {
    return sendText(res, 404, "Unknown path");
  }
  const [, model, method] = gm;
  const apiVer = normalizedPath.match(/\/(v1beta1|v1)\//)?.[1] || "v1";

  const query = new URLSearchParams(url.search);
  query.delete("key");
  const qs = query.toString() ? "?" + query.toString() : "";

  if (!accounts.length) {
    return sendText(res, 500, "No service accounts found (accounts/*.json or SA_1..SA_20)");
  }

  const effectivePerCombo = MAX_ATTEMPTS === 0 ? MAX_PROXIES_PER_COMBO : 0;
  const fullOrder = state.buildOrder(proxies, accounts, locations, {
    maxProxiesPerCombo: effectivePerCombo,
  });
  const order =
    MAX_ATTEMPTS > 0 && fullOrder.length > MAX_ATTEMPTS
      ? fullOrder.slice(0, MAX_ATTEMPTS)
      : fullOrder;

  const body = ["GET", "HEAD"].includes(req.method)
    ? undefined
    : await readRequestBody(req);

  const reqStart = Date.now();
  const attempts = [];
  let lastUpstream = null;
  let lastErrorText = "All proxy/account/location combinations failed";

  let prevSaIdx = null;
  for (let n = 0; n < order.length; n++) {
    const { proxy, sa, saIdx, loc, key } = order[n];
    if (prevSaIdx !== null && saIdx !== prevSaIdx) {
      state.clearVerifiedProxyCooldowns();
    }
    prevSaIdx = saIdx;
    const isLast = n === order.length - 1;
    const attemptStart = Date.now();

    let token;
    try {
      token = await getAccessToken(sa);
    } catch (err) {
      const latencyMs = Date.now() - attemptStart;
      lastErrorText = `Token error: ${err.message}`;
      attempts.push({
        proxy,
        accountLabel: sa._label,
        location: loc,
        status: "TOKEN_ERR",
        latencyMs,
        error: err.message,
      });
      state.recordAttempt({ proxy, comboKey: key, ok: false, status: "TOKEN_ERR", latencyMs });
      if (!isLast) continue;
      break;
    }

    const target = buildTargetUrl(proxy, sa, loc, apiVer, model, method, qs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let upstreamRes;
    try {
      upstreamRes = await fetch(target, {
        method: req.method,
        headers: {
          "content-type": req.headers["content-type"] || "application/json",
          authorization: `Bearer ${token}`,
        },
        body,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const latencyMs = Date.now() - attemptStart;
      const errCode = err.name === "AbortError" ? "TIMEOUT" : "NET_ERR";
      lastErrorText = `${errCode}: ${err.message}`;
      attempts.push({
        proxy,
        accountLabel: sa._label,
        location: loc,
        status: errCode,
        latencyMs,
        error: err.message,
      });
      state.recordAttempt({ proxy, comboKey: key, ok: false, status: errCode, latencyMs });
      if (!isLast) continue;
      break;
    }
    clearTimeout(timer);

    const latencyMs = Date.now() - attemptStart;
    if (upstreamRes.status === 401) {
      invalidateToken(sa.client_email);
    }

    const shouldRetry = RETRY_STATUS.includes(upstreamRes.status) && !isLast;
    attempts.push({
      proxy,
      accountLabel: sa._label,
      location: loc,
      status: upstreamRes.status,
      latencyMs,
    });
    state.recordAttempt({
      proxy,
      comboKey: key,
      ok: upstreamRes.ok,
      status: upstreamRes.status,
      latencyMs,
    });

    if (shouldRetry) {
      try {
        await upstreamRes.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      continue;
    }

    lastUpstream = { upstreamRes, key };
    break;
  }

  const totalLatencyMs = Date.now() - reqStart;

  if (!lastUpstream) {
    state.recordRequestComplete({ ok: false, latencyMs: totalLatencyMs, winningKey: null });
    monitor.logRequest({
      id: `${reqStart}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      model,
      method,
      finalStatus: 502,
      totalLatencyMs,
      attempts,
      winningKey: null,
    });
    monitor.broadcast("snapshot", buildStatusSnapshot());
    return sendText(res, 502, lastErrorText);
  }

  const { upstreamRes, key } = lastUpstream;
  state.recordRequestComplete({
    ok: upstreamRes.ok,
    latencyMs: totalLatencyMs,
    winningKey: upstreamRes.ok ? key : null,
  });

  monitor.logRequest({
    id: `${reqStart}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    model,
    method,
    finalStatus: upstreamRes.status,
    totalLatencyMs,
    attempts,
    winningKey: upstreamRes.ok ? key : null,
  });
  monitor.broadcast("snapshot", buildStatusSnapshot());

  const outHeaders = { ...corsHeaders() };
  for (const [hKey, hVal] of upstreamRes.headers.entries()) {
    if (!HOP_BY_HOP_HEADERS.has(hKey.toLowerCase())) {
      outHeaders[hKey] = hVal;
    }
  }
  res.writeHead(upstreamRes.status, outHeaders);

  if (upstreamRes.body) {
    const nodeStream = Readable.fromWeb(upstreamRes.body);
    nodeStream.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
  } else {
    res.end();
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      return res.end();
    }
    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
    const handled = await handleDashboardRoutes(req, res, url);
    if (handled) return;
    await handleProxyRequest(req, res, url);
  } catch (err) {
    console.error("[server] Unhandled error:", err);
    if (!res.headersSent) {
      sendText(res, 500, `Internal server error: ${err.message}`);
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  const comboLimitText =
    MAX_ATTEMPTS === 0
      ? MAX_PROXIES_PER_COMBO > 0
        ? `조합당 프록시 ${MAX_PROXIES_PER_COMBO}개`
        : "조합당 제한 없음"
      : `전체 최대 ${MAX_ATTEMPTS}회`;

  monitor.logInfo(`Vertex AI 로컬 프록시 서버 시작: http://${HOST}:${PORT}`);
  monitor.logInfo(`실시간 웹 대시보드: http://${HOST}:${PORT}/ui`);
  monitor.logInfo(`파일 로그 저장 경로: ${logsDir}`);
  monitor.logInfo(
    `로드 완료 — 프록시 ${proxies.length}개 | 서비스 계정 ${accounts.length}개 | 리전 ${locations.length}개 (${locations.join(", ")}) | 429 쿨다운 ${PROXY_COOLDOWN_SEC}초 (0% 최대 ${PROXY_MAX_COOLDOWN_SEC}초) | ${comboLimitText}`
  );
  if (!PROXY_KEY) {
    monitor.logInfo("경고: PROXY_KEY가 설정되지 않았습니다. .env 파일을 확인하세요.");
  }
  if (!accounts.length) {
    monitor.logInfo("경고: accounts/ 폴더에 서비스 계정 JSON 키를 넣거나 .env에 SA_1을 설정하세요.");
  }
});

process.on("SIGINT", () => {
  state.saveNow();
  process.exit(0);
});
process.on("SIGTERM", () => {
  state.saveNow();
  process.exit(0);
});
