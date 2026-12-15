/**
 * "Sign in with ChatGPT" — ChatGPT plan usage for open-source / locally run
 * apps, implemented to OpenAI's published flow:
 *   https://developers.openai.com/siwc/token-sharing-open-source
 *
 * What this does and does not do (keep it that way — these are the rules):
 *  - Registers a per-user dynamic OAuth client through the user's own browser
 *    (`client_id=dynamic_agent_client`), PKCE S256, loopback redirect on
 *    127.0.0.1. No client secret, no partner key.
 *  - Calls only https://api.openai.com/v1 with the issued token. Never ChatGPT
 *    `backend-api`, and never a token belonging to another tool (we do not read
 *    ~/.codex or any other app's credentials).
 *  - Tokens live in the 0600 credentials file only. They are never logged, put
 *    in a URL, or sent anywhere except OpenAI's auth and API hosts.
 *  - On failure we stop. We never fall back to a different billing path.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { configPath } from "../../utils/config.js";
import { assertPrivateDir, deleteCredential, getCredential, setCredential } from "../../utils/credentials.js";
import { CliError } from "../../utils/output.js";
import { redactSecrets } from "../providers/redact.js";

export const CHATGPT_PROVIDER_ID = "chatgpt";
export const CHATGPT_API_BASE = "https://api.openai.com/v1";
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
/** Shown to the user on OpenAI's consent screen; must be the app's real, consistent name. */
const AGENT_NAME = "Suwappu CLI";
const CALLBACK_PATH = "/auth/callback";
const PREFERRED_PORT = 1455;
const HTTP_TIMEOUT_MS = 30_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
/** Refresh this long before expiry. */
const REFRESH_SKEW_MS = 120_000;

/** Refresh failures that mean the session is gone: clear tokens and sign in again. */
const FATAL_REFRESH_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

// ── Non-secret host state (host id + account/client mapping) ────────────────

interface Registration {
  clientId: string;
  subject: string;
  email?: string;
}

interface HostState {
  /** Opaque, stable, per-install. Not a credential, not user-identifying. */
  hostId?: string;
  registrations: Registration[];
  /** First-sign-in notice already shown. */
  welcomed?: boolean;
}

function configDir(): string {
  return path.dirname(configPath());
}

function hostStatePath(): string {
  return path.join(configDir(), "chatgpt.json");
}

function writePrivateJson(file: string, value: unknown): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertPrivateDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function readHostState(): HostState {
  try {
    const parsed = JSON.parse(fs.readFileSync(hostStatePath(), "utf8")) as Partial<HostState>;
    return {
      hostId: typeof parsed.hostId === "string" ? parsed.hostId : undefined,
      registrations: Array.isArray(parsed.registrations) ? parsed.registrations : [],
      welcomed: parsed.welcomed === true,
    };
  } catch {
    return { registrations: [] };
  }
}

/** The host id must exist on disk BEFORE the first sign-in and never change. */
function ensureHostId(): string {
  const state = readHostState();
  if (state.hostId) return state.hostId;
  const hostId = `urn:uuid:${crypto.randomUUID()}`;
  writePrivateJson(hostStatePath(), { ...state, hostId });
  return hostId;
}

// ── Small helpers ───────────────────────────────────────────────────────────

const b64url = (buf: Buffer) => buf.toString("base64url");

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  earliest_refresh_at?: number | string;
}

class OAuthError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function postForm(url: string, form: Record<string, string>, secrets: string[]): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    throw new OAuthError("network_error", 0, `Could not reach OpenAI: ${msg}`);
  }
}

async function tokenRequest(form: Record<string, string>, secrets: string[]): Promise<TokenResponse> {
  const res = await postForm(TOKEN_URL, form, secrets);
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-JSON error body — handled below
  }
  if (!res.ok) {
    const nested = body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : undefined;
    const code = String(nested?.code ?? (typeof body.error === "string" ? body.error : "") ?? "") || `http_${res.status}`;
    const detail = String(nested?.message ?? body.error_description ?? "").slice(0, 300);
    throw new OAuthError(code, res.status, redactSecrets(`${code}${detail ? `: ${detail}` : ""}`, secrets));
  }
  return body as TokenResponse;
}

// ── ID token validation (RS256 against OpenAI's published JWKS) ─────────────

interface IdClaims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nonce?: string;
  sub?: string;
  email?: string;
}

async function fetchJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), headers: { accept: "application/json" } });
  if (!res.ok) throw new CliError("chatgpt_login_failed", `Could not load ${url} (HTTP ${res.status}).`);
  return (await res.json()) as Record<string, unknown>;
}

async function validateIdToken(idToken: string, expected: { clientId: string; nonce: string }): Promise<IdClaims> {
  const fail = (why: string) => new CliError("chatgpt_login_failed", `ID token rejected: ${why}. Nothing was saved.`);
  const parts = idToken.split(".");
  if (parts.length !== 3) throw fail("malformed token");
  let header: { alg?: string; kid?: string };
  let claims: IdClaims;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw fail("malformed token");
  }
  // Pin the algorithm: never let the token choose (no "none", no HMAC confusion).
  if (header.alg !== "RS256") throw fail(`unexpected algorithm ${String(header.alg)}`);

  const discovery = await fetchJson(DISCOVERY_URL);
  const jwksUri = String(discovery.jwks_uri ?? "");
  if (!jwksUri.startsWith(`${ISSUER}/`)) throw fail("unexpected JWKS location");
  const jwks = (await fetchJson(jwksUri)) as { keys?: Array<Record<string, unknown>> };
  const jwk = (jwks.keys ?? []).find((k) => k.kid === header.kid && k.kty === "RSA");
  if (!jwk) throw fail("signing key not found");

  const key = crypto.createPublicKey({ key: jwk as import("node:crypto").JsonWebKeyInput["key"], format: "jwk" });
  const ok = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    key,
    Buffer.from(parts[2], "base64url"),
  );
  if (!ok) throw fail("bad signature");

  if (claims.iss !== ISSUER) throw fail("wrong issuer");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(expected.clientId)) throw fail("wrong audience");
  if (typeof claims.exp !== "number" || claims.exp * 1000 < Date.now() - 60_000) throw fail("expired");
  if (claims.nonce !== expected.nonce) throw fail("nonce mismatch");
  if (!claims.sub) throw fail("no subject");
  return claims;
}

// ── Loopback callback listener ──────────────────────────────────────────────

interface CallbackListener {
  redirectUri: string;
  /**
   * One-time local link that 302s to the real authorize URL. The browser is
   * opened on THIS link, so the authorize URL (state, nonce, PKCE challenge,
   * id_token_hint) never appears in a process list or on the terminal.
   */
  startUrl: string;
  /** Arms the listener: where /start redirects, and the only state it accepts. */
  arm(authorizeUrl: string, expectedState: string): void;
  wait(): Promise<URLSearchParams>;
  close(): void;
}

const DONE_PAGE = (ok: boolean) =>
  `<!doctype html><meta charset="utf-8"><title>Suwappu CLI</title><body style="font:16px system-ui;margin:4rem auto;max-width:32rem">` +
  (ok
    ? "<h2>Signed in.</h2><p>You can close this tab and return to your terminal.</p>"
    : "<h2>Sign-in was not completed.</h2><p>Return to your terminal for details.</p>") +
  "</body>";

function listen(port: number): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once("error", reject);
    // 127.0.0.1 only — never 0.0.0.0, never "localhost".
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === "object" && addr ? addr.port : port });
    });
  });
}

function sameSecret(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

async function startCallbackListener(): Promise<CallbackListener> {
  let bound: { server: http.Server; port: number };
  try {
    bound = await listen(PREFERRED_PORT);
  } catch {
    bound = await listen(0); // only the port may vary between sign-ins
  }
  const { server, port } = bound;
  const startToken = b64url(crypto.randomBytes(24));
  let authorizeUrl: string | undefined;
  let expectedState: string | undefined;
  let resolveParams: (p: URLSearchParams) => void = () => {};
  let params: Promise<URLSearchParams> = new Promise(() => {});
  server.on("request", (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    // Reject DNS-rebinding and anything not addressed to this exact listener.
    if (req.method !== "GET" || req.headers.host !== `127.0.0.1:${port}`) {
      res.writeHead(400).end();
      return;
    }
    if (url.pathname === `/start/${startToken}` && authorizeUrl) {
      res.writeHead(302, { location: authorizeUrl, "cache-control": "no-store", "referrer-policy": "no-referrer" });
      res.end();
      return;
    }
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end();
      return;
    }
    // A request without this attempt's state is not our callback (another
    // local process, or a web page probing the port). Ignore it and keep
    // waiting, so it can neither inject a code nor cancel the sign-in.
    if (!expectedState || !sameSecret(url.searchParams.get("state") ?? "", expectedState)) {
      res.writeHead(400, { "cache-control": "no-store" }).end();
      return;
    }
    // Static page only: never reflect query parameters into HTML.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(DONE_PAGE(!url.searchParams.has("error") && url.searchParams.has("code")));
    resolveParams(url.searchParams);
  });
  return {
    redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    startUrl: `http://127.0.0.1:${port}/start/${startToken}`,
    arm: (u, st) => {
      authorizeUrl = u;
      expectedState = st;
      // One callback per armed attempt; re-arming starts a fresh wait.
      params = new Promise<URLSearchParams>((resolve) => {
        resolveParams = resolve;
      });
    },
    wait: () =>
      Promise.race([
        params,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new CliError("chatgpt_login_timeout", "Timed out waiting for the browser sign-in.")),
            LOGIN_TIMEOUT_MS,
          ).unref(),
        ),
      ]),
    close: () => {
      server.close();
      server.closeAllConnections?.();
    },
  };
}

function openBrowser(url: string): void {
  // Headless / SSH: the user opens the printed URL themselves.
  if (process.env.SUWAPPU_NO_BROWSER) return;
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The URL is also printed; the user can open it by hand.
  }
}

// ── Public API ──────────────────────────────────────────────────────────────

export interface ChatGptLoginResult {
  email?: string;
  subject: string;
  /** True the first time this install signs in with plan usage — show the one-time notice. */
  firstSignIn: boolean;
}

export interface ChatGptLoginOptions {
  /** Register a new account/workspace instead of re-authorizing the saved one. */
  newAccount?: boolean;
  /** Receives a one-time local link (127.0.0.1) that redirects to OpenAI. Safe to print. */
  onAuthorizeUrl?: (url: string, attempt: number) => void;
}

export async function loginWithChatGpt(opts: ChatGptLoginOptions = {}): Promise<ChatGptLoginResult> {
  const hostId = ensureHostId(); // persisted before the first sign-in
  const state0 = readHostState();
  const saved = opts.newAccount ? undefined : state0.registrations[state0.registrations.length - 1];
  const existing = getCredential(CHATGPT_PROVIDER_ID);
  const retainedIdToken =
    saved && existing?.type === "oauth" && existing.extra?.clientId === saved.clientId
      ? existing.extra?.idToken
      : undefined;

  const listener = await startCallbackListener();
  try {
    // `issued` = a client id OpenAI issued during THIS login whose first code
    // could not be exchanged. Per the sign-in docs, that code is discarded and
    // authorization is started again with the issued id (not a new registration).
    let issued: string | undefined;
    for (let attempt = 1; ; attempt++) {
      const state = b64url(crypto.randomBytes(32));
      const nonce = b64url(crypto.randomBytes(32));
      const verifier = b64url(crypto.randomBytes(48));
      const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
      const knownClientId = issued ?? saved?.clientId;

      const query = new URLSearchParams({
        client_id: knownClientId ?? DYNAMIC_CLIENT_ID,
        ext_agent_host_id: hostId,
        response_type: "code",
        redirect_uri: listener.redirectUri,
        scope: SCOPES,
        resource: CHATGPT_API_BASE,
        state,
        nonce,
        code_challenge_method: "S256",
        code_challenge: challenge,
      });
      if (!knownClientId) query.set("agent_name_hint", AGENT_NAME); // initial registration only
      if (saved?.email && !issued) query.set("login_hint", saved.email);
      // The hint is a token: it reaches OpenAI's authorize endpoint via the
      // browser redirect only — never the terminal, never a command line.
      if (retainedIdToken && !issued) query.set("id_token_hint", retainedIdToken);

      listener.arm(`${AUTHORIZE_URL}?${query.toString()}`, state);
      opts.onAuthorizeUrl?.(listener.startUrl, attempt);
      openBrowser(listener.startUrl);

      const cb = await listener.wait();

      // 1. state first, before trusting anything else in the callback.
      if (!sameSecret(cb.get("state") ?? "", state)) {
        throw new CliError("chatgpt_login_failed", "Sign-in response did not match this attempt (state mismatch). Nothing was saved.");
      }
      const error = cb.get("error");
      if (error === "access_denied") {
        throw new CliError(
          "chatgpt_access_denied",
          "ChatGPT plan use was not authorized. Run `suwappu login chatgpt` again if you want to enable it.",
        );
      }
      if (error) throw new CliError("chatgpt_login_failed", `Sign-in failed: ${error.slice(0, 80)}`);
      const code = cb.get("code");
      if (!code) throw new CliError("chatgpt_login_failed", "Sign-in response had no authorization code.");

      // 2. The issued client id.
      const returnedClientId = cb.get("client_id") ?? undefined;
      let clientId: string;
      if (knownClientId) {
        if (returnedClientId && returnedClientId !== knownClientId) {
          throw new CliError("chatgpt_login_failed", "Sign-in returned a different client than expected. Nothing was saved.");
        }
        clientId = knownClientId;
      } else {
        if (!returnedClientId || returnedClientId === DYNAMIC_CLIENT_ID) {
          throw new CliError("chatgpt_login_failed", "Registration was incomplete (no client id was issued). Nothing was saved.");
        }
        clientId = returnedClientId;
      }

      // 3. Exchange.
      let tokens: TokenResponse;
      try {
        tokens = await tokenRequest(
          {
            grant_type: "authorization_code",
            client_id: clientId,
            code,
            code_verifier: verifier,
            redirect_uri: listener.redirectUri,
            resource: CHATGPT_API_BASE,
          },
          [code, verifier],
        );
      } catch (err) {
        if (err instanceof OAuthError && err.code === "invalid_grant" && attempt === 1 && !saved) {
          issued = clientId; // keep the registration; discard only the code
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const status = err instanceof OAuthError && err.status ? ` HTTP ${err.status}` : "";
        throw new CliError("chatgpt_login_failed", `Token exchange failed (${msg}${status}). Run \`suwappu login chatgpt\` to try again.`);
      }
      if (!tokens.access_token || !tokens.id_token) {
        throw new CliError("chatgpt_login_failed", "Token response was incomplete. Nothing was saved.");
      }

      // 4. Validate identity, then the plan-usage permission itself.
      const claims = await validateIdToken(tokens.id_token, { clientId, nonce });
      const subject = claims.sub as string;
      if (saved && saved.subject !== subject) {
        throw new CliError(
          "chatgpt_login_failed",
          "You signed in as a different ChatGPT account than the saved one. Nothing was changed. Use `suwappu login chatgpt --new-account` to add another account.",
        );
      }
      const granted = (tokens.scope ?? "").split(/\s+/).filter(Boolean);
      if (!granted.includes(PLAN_SCOPE)) {
        throw new CliError(
          "chatgpt_plan_not_granted",
          "Signed in, but ChatGPT plan usage was not granted for this app, so nothing was saved. Plan usage needs an eligible ChatGPT plan and your approval on the consent screen.",
        );
      }

      // 5. Persist: tokens in the 0600 credentials file, non-secret mapping alongside.
      saveTokens(tokens, { clientId, subject, email: claims.email, idToken: tokens.id_token });
      const fresh = readHostState();
      const registrations = fresh.registrations.filter((r) => r.clientId !== clientId);
      registrations.push({ clientId, subject, email: claims.email });
      const firstSignIn = !fresh.welcomed;
      writePrivateJson(hostStatePath(), { ...fresh, hostId, registrations, welcomed: true });

      return { email: claims.email, subject, firstSignIn };
    }
  } finally {
    listener.close();
  }
}

function saveTokens(
  tokens: TokenResponse,
  ids: { clientId: string; subject: string; email?: string; idToken?: string },
): void {
  const extra: Record<string, string> = { clientId: ids.clientId, subject: ids.subject, issuer: ISSUER };
  if (ids.email) extra.email = ids.email;
  if (ids.idToken) extra.idToken = ids.idToken;
  if (tokens.earliest_refresh_at != null) extra.earliestRefreshAt = String(tokens.earliest_refresh_at);
  // Access token, expiry, scopes and the rotated refresh token are replaced together.
  setCredential(CHATGPT_PROVIDER_ID, {
    type: "oauth",
    accessToken: tokens.access_token as string,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    scope: tokens.scope,
    extra,
    savedAt: new Date().toISOString(),
  });
}

// ── Refresh (serialized across processes — the refresh token rotates) ───────

function lockPath(): string {
  return path.join(configDir(), "chatgpt.refresh.lock");
}

const LOCK_STALE_MS = 60_000;

async function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const file = lockPath();
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 45_000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(file, "wx", 0o600));
      break;
    } catch {
      try {
        // A holder that died mid-refresh must not block sign-in forever. A live
        // holder keeps the mtime fresh (heartbeat below), so "old" means dead.
        // Break by rename: atomic, so exactly one waiter wins the break.
        if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) {
          const grave = `${file}.stale-${crypto.randomBytes(6).toString("hex")}`;
          fs.renameSync(file, grave);
          fs.unlinkSync(grave);
          continue;
        }
      } catch {
        // lock vanished, or another process broke it first — retry
      }
      if (Date.now() > deadline) {
        throw new CliError("chatgpt_refresh_busy", "Another suwappu process is refreshing the ChatGPT session. Try again in a moment.");
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } catch {
      // lock gone — nothing to keep alive
    }
  }, 10_000);
  heartbeat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try {
      fs.unlinkSync(file);
    } catch {
      // already gone
    }
  }
}

function needsRefresh(expiresAt: number | undefined): boolean {
  return !expiresAt || expiresAt - Date.now() < REFRESH_SKEW_MS;
}

/** Returns a currently valid access token, refreshing first when it is near expiry. */
export async function getChatGptAccessToken(): Promise<string> {
  const notSignedIn = () =>
    new CliError("not_authenticated", "Not signed in to ChatGPT. Run `suwappu login chatgpt`.");
  const cred = getCredential(CHATGPT_PROVIDER_ID);
  if (!cred || cred.type !== "oauth") throw notSignedIn();
  if (!needsRefresh(cred.expiresAt)) return cred.accessToken;

  return withRefreshLock(async () => {
    // Another process may have rotated the token while we waited for the lock.
    const current = getCredential(CHATGPT_PROVIDER_ID);
    if (!current || current.type !== "oauth") throw notSignedIn();
    if (!needsRefresh(current.expiresAt)) return current.accessToken;
    const clientId = current.extra?.clientId;
    if (!current.refreshToken || !clientId) {
      throw new CliError("reauth_required", "ChatGPT session expired. Run `suwappu login chatgpt`.");
    }
    try {
      const tokens = await tokenRequest(
        // `scope` is deliberately omitted so the existing grant is retained.
        { grant_type: "refresh_token", client_id: clientId, refresh_token: current.refreshToken, resource: CHATGPT_API_BASE },
        [current.refreshToken, current.accessToken],
      );
      if (!tokens.access_token) throw new OAuthError("invalid_response", 200, "no access token in refresh response");
      saveTokens(
        { ...tokens, refresh_token: tokens.refresh_token ?? current.refreshToken },
        {
          clientId,
          subject: current.extra?.subject ?? "",
          email: current.extra?.email,
          idToken: tokens.id_token ?? current.extra?.idToken,
        },
      );
      return tokens.access_token;
    } catch (err) {
      if (err instanceof OAuthError && FATAL_REFRESH_CODES.has(err.code)) {
        deleteCredential(CHATGPT_PROVIDER_ID); // the session is gone; keep the account/client mapping
        throw new CliError("reauth_required", "Your ChatGPT session ended. Run `suwappu login chatgpt` to sign in again.");
      }
      if (err instanceof OAuthError && err.code === "invalid_client") {
        throw new CliError("chatgpt_client_invalid", "OpenAI rejected this app registration. Run `suwappu login chatgpt --new-account`.");
      }
      // Transient (network / 5xx): keep the credentials and let the user retry.
      const msg = err instanceof Error ? err.message : String(err);
      throw new CliError("chatgpt_refresh_failed", `Could not refresh the ChatGPT session (${msg}). Your sign-in was kept; try again.`);
    }
  });
}

// ── Sign out ────────────────────────────────────────────────────────────────

export interface ChatGptLogoutResult {
  wasSignedIn: boolean;
  /** False = local tokens were cleared but OpenAI did not confirm revocation. */
  revoked: boolean;
}

export async function logoutChatGpt(): Promise<ChatGptLogoutResult> {
  const cred = getCredential(CHATGPT_PROVIDER_ID);
  if (!cred || cred.type !== "oauth") return { wasSignedIn: false, revoked: false };

  let revoked = false;
  const clientId = cred.extra?.clientId;
  if (cred.refreshToken && clientId) {
    for (let attempt = 0; attempt < 3 && !revoked; attempt++) {
      try {
        const discovery = await fetchJson(DISCOVERY_URL);
        const endpoint = String(discovery.revocation_endpoint ?? "");
        if (!endpoint.startsWith(`${ISSUER}/`)) break;
        const res = await postForm(
          endpoint,
          { token: cred.refreshToken, token_type_hint: "refresh_token", client_id: clientId },
          [cred.refreshToken],
        );
        if (res.status === 200) revoked = true;
        else if (res.status < 500) break; // not retryable
      } catch {
        // network failure — back off and retry
      }
      if (!revoked) await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  // Clear tokens either way. The host id and account/client mapping stay for a later sign-in.
  deleteCredential(CHATGPT_PROVIDER_ID);
  return { wasSignedIn: true, revoked };
}

export interface ChatGptStatus {
  signedIn: boolean;
  email?: string;
  expiresAt?: number;
  planUsageGranted: boolean;
}

export function chatGptStatus(): ChatGptStatus {
  const cred = getCredential(CHATGPT_PROVIDER_ID);
  if (!cred || cred.type !== "oauth") return { signedIn: false, planUsageGranted: false };
  return {
    signedIn: true,
    email: cred.extra?.email,
    expiresAt: cred.expiresAt,
    planUsageGranted: (cred.scope ?? "").split(/\s+/).includes(PLAN_SCOPE),
  };
}
