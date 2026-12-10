import fs from "node:fs";
import path from "node:path";

export class StateStore {
  constructor(filePath = path.resolve(process.cwd(), "state.json")) {
    this.filePath = filePath;
    this.lastKey = null;
    this.proxyStats = {};
    this.comboStats = {};
    this.totals = {
      requests: 0,
      success: 0,
      fail: 0,
      totalLatencyMs: 0,
    };
    this._saveTimer = null;
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (data.lastKey) this.lastKey = data.lastKey;
      if (data.proxyStats && typeof data.proxyStats === "object") {
        this.proxyStats = data.proxyStats;
      }
      if (data.comboStats && typeof data.comboStats === "object") {
        this.comboStats = data.comboStats;
      }
      if (data.totals && typeof data.totals === "object") {
        this.totals = { ...this.totals, ...data.totals };
      }
    } catch (err) {
      console.warn(`[state] Could not load ${this.filePath}: ${err.message}`);
    }
  }

  _scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, 300);
  }

  saveNow() {
    try {
      const payload = {
        lastKey: this.lastKey,
        proxyStats: this.proxyStats,
        comboStats: this.comboStats,
        totals: this.totals,
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(this.filePath, JSON.stringify(payload, null, 2), "utf8");
    } catch (err) {
      console.warn(`[state] Failed to save ${this.filePath}: ${err.message}`);
    }
  }

  _ensureProxy(proxy) {
    if (!this.proxyStats[proxy]) {
      this.proxyStats[proxy] = {
        success: 0,
        fail: 0,
        totalLatencyMs: 0,
        lastStatus: null,
        lastSuccessAt: null,
        lastFailAt: null,
      };
    }
    return this.proxyStats[proxy];
  }

  _ensureCombo(comboKey) {
    if (!this.comboStats[comboKey]) {
      this.comboStats[comboKey] = {
        success: 0,
        fail: 0,
        lastStatus: null,
        lastUsedAt: null,
      };
    }
    return this.comboStats[comboKey];
  }

  recordAttempt({ proxy, comboKey, ok, status, latencyMs }) {
    const nowIso = new Date().toISOString();
    const ps = this._ensureProxy(proxy);
    const cs = this._ensureCombo(comboKey);

    ps.lastStatus = status;
    cs.lastStatus = status;
    cs.lastUsedAt = nowIso;

    if (ok) {
      ps.success += 1;
      ps.totalLatencyMs += latencyMs || 0;
      ps.lastSuccessAt = nowIso;
      cs.success += 1;
    } else {
      ps.fail += 1;
      ps.lastFailAt = nowIso;
      cs.fail += 1;
    }
    this._scheduleSave();
  }

  recordRequestComplete({ ok, latencyMs, winningKey }) {
    this.totals.requests += 1;
    if (ok) {
      this.totals.success += 1;
      if (winningKey) this.lastKey = winningKey;
    } else {
      this.totals.fail += 1;
    }
    this.totals.totalLatencyMs += latencyMs || 0;
    this._scheduleSave();
  }

  resetStats() {
    this.proxyStats = {};
    this.comboStats = {};
    this.totals = {
      requests: 0,
      success: 0,
      fail: 0,
      totalLatencyMs: 0,
    };
    this.saveNow();
  }

  /**
   * Sort proxies so that:
   * 1) Proxies with at least 1 recorded success come first, ordered by:
   *    successRate DESC -> success count DESC -> lastSuccessAt DESC
   * 2) Remaining proxies (never succeeded yet): untried first, then failed-only.
   */
  getRankedProxies(proxies) {
    return [...proxies].sort((a, b) => {
      const sa = this.proxyStats[a];
      const sb = this.proxyStats[b];
      const aSucc = sa?.success || 0;
      const bSucc = sb?.success || 0;
      const aTotal = aSucc + (sa?.fail || 0);
      const bTotal = bSucc + (sb?.fail || 0);

      // Group 1: has recorded success vs Group 2: no recorded success
      if (aSucc > 0 && bSucc === 0) return -1;
      if (bSucc > 0 && aSucc === 0) return 1;

      if (aSucc > 0 && bSucc > 0) {
        const aRate = aSucc / aTotal;
        const bRate = bSucc / bTotal;
        if (Math.abs(bRate - aRate) > 1e-6) return bRate - aRate;
        if (bSucc !== aSucc) return bSucc - aSucc;
        const aTime = sa?.lastSuccessAt ? Date.parse(sa.lastSuccessAt) : 0;
        const bTime = sb?.lastSuccessAt ? Date.parse(sb.lastSuccessAt) : 0;
        return bTime - aTime;
      }

      // Both have 0 successes: untried comes before failed-only
      if (aTotal === 0 && bTotal > 0) return -1;
      if (bTotal === 0 && aTotal > 0) return 1;
      return aTotal - bTotal;
    });
  }

  /**
   * Build execution order:
   * - lastKey (last successful proxy@account@location) first
   * - then iterate: Proxy (highest success rate -> remaining) -> Account -> Location
   *   (keeps Vertex AI prompt cache + OAuth token cache intact as long as possible)
   */
  buildOrder(proxies, accounts, locations) {
    const rankedProxies = this.getRankedProxies(proxies);
    const combos = [];

    for (const loc of locations) {
      for (let saIdx = 0; saIdx < accounts.length; saIdx++) {
        const sa = accounts[saIdx];
        for (const proxy of rankedProxies) {
          const key = `${proxy}|${saIdx}@${loc}`;
          combos.push({ proxy, sa, saIdx, loc, key });
        }
      }
    }

    const first = this.lastKey
      ? combos.find((c) => c.key === this.lastKey)
      : null;
    if (!first) return combos;
    return [first, ...combos.filter((c) => c !== first)];
  }

  getProxySummary(proxies) {
    const ranked = this.getRankedProxies(proxies);
    return ranked.map((proxy, rank) => {
      const st = this.proxyStats[proxy] || {
        success: 0,
        fail: 0,
        totalLatencyMs: 0,
        lastStatus: null,
        lastSuccessAt: null,
        lastFailAt: null,
      };
      const total = st.success + st.fail;
      return {
        rank: rank + 1,
        proxy,
        success: st.success,
        fail: st.fail,
        total,
        successRate: total > 0 ? Number(((st.success / total) * 100).toFixed(1)) : null,
        avgLatencyMs: st.success > 0 ? Math.round(st.totalLatencyMs / st.success) : null,
        lastStatus: st.lastStatus,
        lastSuccessAt: st.lastSuccessAt,
        lastFailAt: st.lastFailAt,
      };
    });
  }
}
