import fs from "node:fs";
import path from "node:path";

const ZERO_SUCCESS_MULTIPLIERS = [1, 3, 7, 20, 40];

export class StateStore {
  constructor(filePath = path.resolve(process.cwd(), "state.json"), options = {}) {
    this.filePath = filePath;
    this.cooldownSec = Math.max(0, Number(options.cooldownSec ?? 45));
    this.maxCooldownSec = Math.max(
      this.cooldownSec,
      Number(options.maxCooldownSec ?? 1800)
    );
    this.lastKey = null;
    this.proxyStats = {};
    this.comboStats = {};
    this.disabledProxies = new Set();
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
      if (Array.isArray(data.disabledProxies)) {
        this.disabledProxies = new Set(data.disabledProxies);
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
        disabledProxies: [...this.disabledProxies],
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
        cooldownUntil: 0,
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

  _computeCooldownSec(ps) {
    if (this.cooldownSec <= 0) return 0;
    // Verified proxy (success >= 1): always use base cooldown
    if (ps.success > 0) return this.cooldownSec;
    // Zero-success proxy: escalate cooldown as fail count increases
    const idx = Math.min(
      Math.max(0, ps.fail - 1),
      ZERO_SUCCESS_MULTIPLIERS.length - 1
    );
    return Math.min(this.maxCooldownSec, this.cooldownSec * ZERO_SUCCESS_MULTIPLIERS[idx]);
  }

  recordAttempt({ proxy, comboKey, ok, status, latencyMs }) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ps = this._ensureProxy(proxy);
    const cs = this._ensureCombo(comboKey);

    ps.lastStatus = status;
    cs.lastStatus = status;
    cs.lastUsedAt = nowIso;

    if (ok) {
      ps.success += 1;
      ps.totalLatencyMs += latencyMs || 0;
      ps.lastSuccessAt = nowIso;
      ps.cooldownUntil = 0;
      cs.success += 1;
    } else {
      ps.fail += 1;
      ps.lastFailAt = nowIso;
      if (status === 429 && this.cooldownSec > 0) {
        const durSec = this._computeCooldownSec(ps);
        ps.cooldownUntil = nowMs + durSec * 1000;
      }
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

  toggleProxyDisabled(proxy) {
    if (this.disabledProxies.has(proxy)) {
      this.disabledProxies.delete(proxy);
      this.saveNow();
      return false;
    }
    this.disabledProxies.add(proxy);
    this.saveNow();
    return true;
  }

  isProxyDisabled(proxy) {
    return this.disabledProxies.has(proxy);
  }

  clearVerifiedProxyCooldowns() {
    let changed = false;
    for (const ps of Object.values(this.proxyStats)) {
      if ((ps.success || 0) > 0 && (ps.cooldownUntil || 0) > 0) {
        ps.cooldownUntil = 0;
        changed = true;
      }
    }
    if (changed) this._scheduleSave();
    return changed;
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

  isProxyInCooldown(proxy, nowMs = Date.now()) {
    const until = this.proxyStats[proxy]?.cooldownUntil || 0;
    return until > nowMs;
  }

  _parseLastKey() {
    if (!this.lastKey) return null;
    const pipeIdx = this.lastKey.indexOf("|");
    if (pipeIdx <= 0) return null;
    const proxy = this.lastKey.slice(0, pipeIdx);
    const rest = this.lastKey.slice(pipeIdx + 1);
    const atIdx = rest.indexOf("@");
    if (atIdx <= 0) return null;
    const saIdx = Number(rest.slice(0, atIdx));
    const loc = rest.slice(atIdx + 1);
    if (!Number.isInteger(saIdx) || saIdx < 0 || !loc) return null;
    return { proxy, saIdx, loc };
  }

  getRankedProxies(proxies, nowMs = Date.now()) {
    return [...proxies].sort((a, b) => {
      const aDis = this.isProxyDisabled(a);
      const bDis = this.isProxyDisabled(b);
      if (aDis !== bDis) return aDis ? 1 : -1;

      const aCool = this.isProxyInCooldown(a, nowMs);
      const bCool = this.isProxyInCooldown(b, nowMs);
      if (aCool !== bCool) return aCool ? 1 : -1;

      if (aCool && bCool) {
        return (this.proxyStats[a]?.cooldownUntil || 0) - (this.proxyStats[b]?.cooldownUntil || 0);
      }

      const sa = this.proxyStats[a];
      const sb = this.proxyStats[b];
      const aSucc = sa?.success || 0;
      const bSucc = sb?.success || 0;
      const aTotal = aSucc + (sa?.fail || 0);
      const bTotal = bSucc + (sb?.fail || 0);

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

      if (aTotal === 0 && bTotal > 0) return -1;
      if (bTotal === 0 && aTotal > 0) return 1;
      return aTotal - bTotal;
    });
  }

  buildOrder(proxies, accounts, locations, options = {}) {
    const nowMs = options.nowMs ?? Date.now();
    const maxProxiesPerCombo = Math.max(0, Number(options.maxProxiesPerCombo || 0));

    const enabledProxies = proxies.filter((p) => !this.isProxyDisabled(p));
    const activePool = enabledProxies.length > 0 ? enabledProxies : proxies;
    const rankedProxies = this.getRankedProxies(activePool, nowMs);
    const parsed = this._parseLastKey();

    const hasValidLastLoc = parsed && locations.includes(parsed.loc);
    const hasValidLastSa = parsed && parsed.saIdx < accounts.length;

    const orderedLocations = hasValidLastLoc
      ? [
          ...locations.slice(locations.indexOf(parsed.loc)),
          ...locations.slice(0, locations.indexOf(parsed.loc)),
        ]
      : [...locations];

    const baseSaIndices = accounts.map((_, i) => i);
    const combos = [];

    for (const loc of orderedLocations) {
      const isLastLoc = hasValidLastLoc && loc === parsed.loc;
      const saIndices =
        isLastLoc && hasValidLastSa
          ? [
              ...baseSaIndices.slice(parsed.saIdx),
              ...baseSaIndices.slice(0, parsed.saIdx),
            ]
          : baseSaIndices;

      for (const saIdx of saIndices) {
        const sa = accounts[saIdx];
        const isLastCombo = isLastLoc && hasValidLastSa && saIdx === parsed.saIdx;

        let comboProxies = rankedProxies;
        if (
          isLastCombo &&
          activePool.includes(parsed.proxy) &&
          !this.isProxyInCooldown(parsed.proxy, nowMs)
        ) {
          comboProxies = [
            parsed.proxy,
            ...rankedProxies.filter((p) => p !== parsed.proxy),
          ];
        }

        if (maxProxiesPerCombo > 0 && comboProxies.length > maxProxiesPerCombo) {
          comboProxies = comboProxies.slice(0, maxProxiesPerCombo);
        }

        for (const proxy of comboProxies) {
          const key = `${proxy}|${saIdx}@${loc}`;
          combos.push({ proxy, sa, saIdx, loc, key });
        }
      }
    }

    return combos;
  }

  getProxySummary(proxies, nowMs = Date.now()) {
    const ranked = this.getRankedProxies(proxies, nowMs);
    return ranked.map((proxy, rank) => {
      const st = this.proxyStats[proxy] || {
        success: 0,
        fail: 0,
        totalLatencyMs: 0,
        lastStatus: null,
        lastSuccessAt: null,
        lastFailAt: null,
        cooldownUntil: 0,
      };
      const total = st.success + st.fail;
      const cooldownRemainingSec =
        st.cooldownUntil && st.cooldownUntil > nowMs
          ? Math.ceil((st.cooldownUntil - nowMs) / 1000)
          : 0;
      return {
        rank: rank + 1,
        proxy,
        disabled: this.isProxyDisabled(proxy),
        success: st.success,
        fail: st.fail,
        total,
        successRate: total > 0 ? Number(((st.success / total) * 100).toFixed(1)) : null,
        avgLatencyMs: st.success > 0 ? Math.round(st.totalLatencyMs / st.success) : null,
        lastStatus: st.lastStatus,
        lastSuccessAt: st.lastSuccessAt,
        lastFailAt: st.lastFailAt,
        cooldownRemainingSec,
      };
    });
  }
}
