import fs from "node:fs";
import path from "node:path";

/**
 * Load key=value pairs from .env into process.env (without overriding existing env vars).
 */
export function loadEnvFile(envPath = path.resolve(process.cwd(), ".env")) {
  if (!fs.existsSync(envPath)) return false;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
  return true;
}

export function normalizeProxyEntry(raw) {
  const s = raw.trim().replace(/\/+$/, "");
  if (!s) return null;
  if (s.toLowerCase() === "direct") return "direct";
  if (/^https?:\/\//i.test(s)) return s;
  return `https://${s}`;
}

export function parseProxyList(raw) {
  if (!raw || !raw.trim()) return ["direct"];
  const seen = new Set();
  const list = [];
  for (const part of raw.split(",")) {
    const norm = normalizeProxyEntry(part);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      list.push(norm);
    }
  }
  return list.length ? list : ["direct"];
}

export function parseLocations(raw, fallback = "global") {
  const list = (raw || fallback)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : [fallback];
}
