import fs from "node:fs";
import path from "node:path";
import { webcrypto } from "node:crypto";

const subtle = globalThis.crypto?.subtle || webcrypto.subtle;
const tokenCache = new Map();

/**
 * Load Google Cloud service accounts from accounts/*.json and SA_1..SA_20 env vars.
 */
export function loadAccounts(env = process.env, accountsDir = path.resolve(process.cwd(), "accounts")) {
  const accounts = [];
  const seenEmails = new Set();

  // 1) accounts/*.json files (sorted alphabetically)
  if (fs.existsSync(accountsDir)) {
    const files = fs
      .readdirSync(accountsDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    for (const file of files) {
      try {
        const full = path.join(accountsDir, file);
        const sa = JSON.parse(fs.readFileSync(full, "utf8"));
        if (sa?.client_email && sa?.private_key && sa?.project_id) {
          if (!seenEmails.has(sa.client_email)) {
            seenEmails.add(sa.client_email);
            accounts.push({
              ...sa,
              _label: file.replace(/\.json$/i, ""),
              _source: `accounts/${file}`,
            });
          }
        }
      } catch (err) {
        console.warn(`[auth] Failed to parse accounts/${file}: ${err.message}`);
      }
    }
  }

  // 2) SA_1 .. SA_20 from environment variables
  for (let i = 1; i <= 20; i++) {
    const raw = env[`SA_${i}`];
    if (!raw) continue;
    try {
      const sa = JSON.parse(raw);
      if (sa?.client_email && sa?.private_key && sa?.project_id) {
        if (!seenEmails.has(sa.client_email)) {
          seenEmails.add(sa.client_email);
          accounts.push({
            ...sa,
            _label: `SA_${i}`,
            _source: `env:SA_${i}`,
          });
        }
      }
    } catch (err) {
      console.warn(`[auth] Failed to parse SA_${i}: ${err.message}`);
    }
  }

  return accounts;
}

export async function getAccessToken(sa, timeoutMs = 15000) {
  const now = Math.floor(Date.now() / 1000);
  const cached = tokenCache.get(sa.client_email);
  if (cached && cached.exp > now + 60) {
    return cached.token;
  }

  const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned =
    enc({ alg: "RS256", typ: "JWT" }) +
    "." +
    enc({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    });

  const key = await subtle.importKey(
    "pkcs8",
    pemToBuf(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned)
  );
  const jwt = unsigned + "." + b64url(new Uint8Array(sig));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body:
        "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" +
        jwt,
      signal: controller.signal,
    });
    const data = await res.json();
    if (!data.access_token) {
      throw new Error(JSON.stringify(data));
    }
    const exp = now + (data.expires_in || 3600);
    tokenCache.set(sa.client_email, { token: data.access_token, exp });
    return data.access_token;
  } finally {
    clearTimeout(timer);
  }
}

export function invalidateToken(clientEmail) {
  tokenCache.delete(clientEmail);
}

export function getTokenCacheStatus(accounts) {
  const now = Math.floor(Date.now() / 1000);
  return accounts.map((sa, index) => {
    const cached = tokenCache.get(sa.client_email);
    const remainingSec = cached ? Math.max(0, cached.exp - now) : 0;
    return {
      index,
      label: sa._label,
      email: sa.client_email,
      projectId: sa.project_id,
      source: sa._source,
      hasValidToken: remainingSec > 60,
      remainingSec,
    };
  });
}

function b64url(bytes) {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function pemToBuf(pem) {
  const cleaned = pem
    .replace(/\\n/g, "\n")
    .replace(/-----[^-]+-----/g, "")
    .replace(/\s+/g, "");
  return Buffer.from(cleaned, "base64");
}
