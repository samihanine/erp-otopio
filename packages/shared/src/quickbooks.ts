/**
 * QuickBooks Online (Intuit) — OAuth 2.0 + Accounting API helpers, shared by server and worker.
 * Server-only (uses Buffer / WebCrypto); not exported from the package index so the web bundle never pulls it.
 *
 * Tokens live in `sync_state` under QB_AUTH_KEY, AES-GCM sealed with BETTER_AUTH_SECRET.
 * Intuit rotates refresh tokens: every refresh returns a new one that MUST be saved (the old one dies within 24h).
 */
export const QB_AUTH_KEY = "quickbooks:auth";
export const QB_SCOPE = "com.intuit.quickbooks.accounting";
export const QB_AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
export const QB_TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
export const QB_REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
export const QB_MINOR_VERSION = "75";

export type QbConfig = { clientId: string; clientSecret: string; redirectUri: string; sandbox: boolean; secret: string };
export type QbAuth = {
  realmId: string;
  companyName?: string;
  refreshToken: string;
  refreshExpiresAt: string;
  accessToken?: string;
  accessExpiresAt?: string;
  connectedBy?: string;
  connectedAt: string;
};
type TokenResponse = { access_token?: string; refresh_token?: string; expires_in?: number; x_refresh_token_expires_in?: number; error?: string; error_description?: string };

export function qbConfig(e: Record<string, string | undefined> = process.env): QbConfig {
  const appUrl = (e.APP_URL ?? "http://localhost:5173").replace(/\/$/, "");
  return {
    clientId: e.QUICKBOOKS_CLIENT_ID ?? "",
    clientSecret: e.QUICKBOOKS_CLIENT_SECRET ?? "",
    redirectUri: e.QUICKBOOKS_REDIRECT_URI || `${appUrl}/api/integrations/quickbooks/callback`,
    sandbox: (e.QUICKBOOKS_ENV ?? "production") === "sandbox",
    secret: e.BETTER_AUTH_SECRET ?? "",
  };
}
export const qbConfigured = (c: QbConfig) => Boolean(c.clientId && c.clientSecret);
export const qbApiBase = (c: QbConfig, realmId: string) =>
  `https://${c.sandbox ? "sandbox-quickbooks" : "quickbooks"}.api.intuit.com/v3/company/${realmId}`;

/* ------------------------------- sealing ------------------------------- */
async function key(secret: string) {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`quickbooks:${secret}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function sealAuth(secret: string, v: QbAuth) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(secret), new TextEncoder().encode(JSON.stringify(v))));
  return Buffer.from(new Uint8Array([...iv, ...ct])).toString("base64");
}
export async function unsealAuth(secret: string, s: string): Promise<QbAuth> {
  const b = new Uint8Array(Buffer.from(s, "base64"));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, await key(secret), b.slice(12));
  return JSON.parse(new TextDecoder().decode(pt)) as QbAuth;
}

/* ------------------------------- OAuth ------------------------------- */
export function qbAuthorizeUrl(c: QbConfig, state: string) {
  const u = new URL(QB_AUTHORIZE_URL);
  u.search = new URLSearchParams({ client_id: c.clientId, redirect_uri: c.redirectUri, response_type: "code", scope: QB_SCOPE, state }).toString();
  return u.toString();
}

const basic = (c: QbConfig) => `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64")}`;

async function tokenCall(c: QbConfig, body: Record<string, string>) {
  const r = await fetch(QB_TOKEN_URL, {
    method: "POST",
    headers: { authorization: basic(c), accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const t = (await r.json().catch(() => ({}))) as TokenResponse;
  if (!r.ok || !t.access_token || !t.refresh_token) throw new Error(`Intuit token ${r.status}: ${t.error ?? "?"} ${t.error_description ?? ""}`.trim());
  const now = Date.now();
  return {
    accessToken: t.access_token,
    accessExpiresAt: new Date(now + (t.expires_in ?? 3600) * 1000).toISOString(),
    refreshToken: t.refresh_token,
    refreshExpiresAt: new Date(now + (t.x_refresh_token_expires_in ?? 100 * 86400) * 1000).toISOString(),
  };
}
export const qbExchangeCode = (c: QbConfig, code: string) => tokenCall(c, { grant_type: "authorization_code", code, redirect_uri: c.redirectUri });
export const qbRefresh = (c: QbConfig, refreshToken: string) => tokenCall(c, { grant_type: "refresh_token", refresh_token: refreshToken });

export async function qbRevoke(c: QbConfig, token: string) {
  await fetch(QB_REVOKE_URL, {
    method: "POST",
    headers: { authorization: basic(c), accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ token }),
  }).catch(() => {});
}

/**
 * Returns a valid access token, refreshing (and persisting the rotated refresh token) when needed.
 * `save` must write the sealed auth back to storage.
 */
export async function qbAccessToken(c: QbConfig, auth: QbAuth, save: (a: QbAuth) => Promise<void>) {
  if (auth.accessToken && auth.accessExpiresAt && Date.parse(auth.accessExpiresAt) - Date.now() > 5 * 60_000) return auth.accessToken;
  const t = await qbRefresh(c, auth.refreshToken);
  Object.assign(auth, t);
  await save(auth);
  return t.accessToken;
}

export async function qbGet<T>(c: QbConfig, realmId: string, accessToken: string, path: string, params: Record<string, string> = {}): Promise<T> {
  const u = new URL(`${qbApiBase(c, realmId)}${path}`);
  u.search = new URLSearchParams({ minorversion: QB_MINOR_VERSION, ...params }).toString();
  const r = await fetch(u, { headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } });
  if (!r.ok) throw new Error(`QuickBooks ${r.status} ${path}: ${(await r.text()).slice(0, 300)}`);
  return (await r.json()) as T;
}

/** Runs a QBO SQL-like query across all pages (max 1000 rows per page). */
export async function qbQueryAll<T>(c: QbConfig, realmId: string, accessToken: string, entity: string, where = "") {
  const out: T[] = [];
  for (let start = 1; start < 100_000; start += 1000) {
    const q = `select * from ${entity}${where ? ` where ${where}` : ""} orderby MetaData.LastUpdatedTime startposition ${start} maxresults 1000`;
    const r = await qbGet<{ QueryResponse: Record<string, T[] | number | undefined> }>(c, realmId, accessToken, "/query", { query: q });
    const rows = (r.QueryResponse[entity] as T[] | undefined) ?? [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}
