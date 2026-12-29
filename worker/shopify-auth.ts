/**
 * Shopify access for the payouts Worker: one-time approval, then expiring offline tokens the Worker
 * refreshes itself. It uses its own Shopify app, so the Worker has only the access it needs.
 *
 * Flow (the owner, once): open <worker>/shopify/connect while logged in to Shopify, approve, done.
 * Tokens are never logged or shown.
 */

/**
 * Shopify's OAuth error code (e.g. "shop_not_permitted", "app_not_installed"), for the log.
 * The token endpoint answers with an HTML page titled "400 - Oauth error <code>" (checked
 * 14/12/2026); a JSON {"error": "<code>"} body is handled too. Only a short snake_case code is
 * passed through: the rest of the reply can repeat the client ID and doesn't belong in a log.
 */
export async function oauthReason(res: Response): Promise<string> {
	let text = "";
	try {
		text = (await res.text()).slice(0, 4000);
	} catch {
		return "";
	}
	let code = /Oauth error ([a-z_]{1,64})\b/.exec(text)?.[1] ?? "";
	if (!code) {
		try {
			const body = JSON.parse(text) as { error?: unknown };
			if (typeof body.error === "string") code = body.error;
		} catch {
			// not JSON
		}
	}
	return /^[a-z_]{1,64}$/.test(code) ? `: ${code}` : "";
}

export interface ShopifyAuthEnv {
	/** The store's myshopify subdomain, without ".myshopify.com" (e.g. "acme-store"). */
	SHOPIFY_SHOP: string;
	SHOPIFY_CLIENT_ID: string;
	SHOPIFY_CLIENT_SECRET: string;
	/** Worker KV: Shopify and Xero token pairs, one-time OAuth states, the last run report. */
	STATE: KVNamespace;
}

/**
 * Read only. Must match the scopes on the payouts app's released version in the Dev Dashboard.
 * read_shopify_payments: Shopify named it in its access error for payouts (checked 15/12/2026).
 * read_orders: each sale's delivery and gift-card split.
 */
export const REQUIRED_SCOPES = ["read_shopify_payments", "read_orders"] as const;
export const SHOPIFY_SCOPES = REQUIRED_SCOPES.join(",");

/** Required scopes missing from a granted scope string ("read_orders,read_customers"). */
export function missingScopes(granted: string): string[] {
	const have = new Set(granted.split(",").map((s) => s.trim()));
	return REQUIRED_SCOPES.filter((s) => !have.has(s));
}

export const TOKEN_KEY = "shopify:token";
/** Written only after a correctly signed callback, so the state can't be replayed. */
const USED_STATE_PREFIX = "shopify:state-used:";
const STATE_MAX_AGE_MS = 10 * 60 * 1000;
/** Refresh when the access token has less than this left. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface StoredToken {
	access_token: string;
	refresh_token: string;
	/** Epoch ms. */
	expires_at: number;
	/** Epoch ms. */
	refresh_expires_at: number;
	scope: string;
}

interface TokenReply {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	refresh_token_expires_in?: number;
	scope?: string;
}

function shopHost(env: ShopifyAuthEnv): string {
	return `${env.SHOPIFY_SHOP}.myshopify.com`;
}

function toStored(r: TokenReply, now: number): StoredToken {
	if (!r.access_token || !r.refresh_token || !r.expires_in || !r.refresh_token_expires_in) {
		// A reply without a refresh token would be a non-expiring token: we asked for expiring=1.
		throw new Error("Shopify token reply was missing the expiring token fields");
	}
	return {
		access_token: r.access_token,
		refresh_token: r.refresh_token,
		expires_at: now + r.expires_in * 1000,
		refresh_expires_at: now + r.refresh_token_expires_in * 1000,
		scope: r.scope ?? "",
	};
}

async function tokenRequest(env: ShopifyAuthEnv, params: Record<string, string>, what: string): Promise<TokenReply> {
	const res = await fetch(`https://${shopHost(env)}/admin/oauth/access_token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: new URLSearchParams({ client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET, ...params }),
	});
	if (!res.ok) throw new Error(`Shopify ${what} failed (${res.status}${await oauthReason(res)})`);
	return (await res.json()) as TokenReply;
}

/**
 * A usable access token: the stored one, refreshed first if it is about to expire.
 * Throws a plain-English "reconnect" error when there is no usable token.
 */
export async function getAccessToken(env: ShopifyAuthEnv, connectUrl: string, now = Date.now()): Promise<string> {
	const stored = await env.STATE.get<StoredToken>(TOKEN_KEY, "json");
	const reconnect = (why: string) => new Error(`Shopify not connected (${why}): open ${connectUrl} while logged in to Shopify`);
	if (!stored) throw reconnect("no token yet");
	const missing = missingScopes(stored.scope);
	if (missing.length) throw reconnect(`approval doesn't include ${missing.join(", ")}`);
	if (stored.expires_at - now > REFRESH_MARGIN_MS) return stored.access_token;
	if (stored.refresh_expires_at <= now) throw reconnect("refresh token expired");

	let reply: TokenReply;
	try {
		reply = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: stored.refresh_token }, "token refresh");
	} catch (e) {
		// Shopify answers invalid_request for a refresh token that is expired, replaced or revoked
		// (checked 14/12/2026); OAuth's usual code for that is invalid_grant, so accept both.
		const msg = e instanceof Error ? e.message : String(e);
		if (/\b(invalid_request|invalid_grant)\b/.test(msg)) throw reconnect("refresh refused");
		throw e; // network / 5xx: keep the stored token; the next run retries with it
	}
	const fresh = toStored(reply, now);
	try {
		await env.STATE.put(TOKEN_KEY, JSON.stringify(fresh));
	} catch (e) {
		// Fail closed and loudly: this run does nothing. The stored pair still works, because
		// Shopify keeps a presented refresh token usable until the new one is used, or 30 days
		// after its first use (shopify.dev "Access tokens", How refresh token rotation works).
		// So the next run refreshes again from it; no reconnect needed unless this repeats for weeks.
		throw new Error(
			`couldn't save the refreshed Shopify token (${e instanceof Error ? e.message : String(e)}); nothing done this run, the next run retries`,
		);
	}
	return fresh.access_token;
}

// ---- One-time approval: /shopify/connect and /shopify/callback ----

const enc = new TextEncoder();

export async function hmacHex(secret: string, message: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
	return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/**
 * Shopify signs the callback query: every parameter except hmac (and the legacy signature),
 * sorted by name, joined as name=value with "&", HMAC-SHA256 with the client secret, hex.
 * Libraries differ on whether values are URL-encoded in that message (base64 "host" can hold
 * "="), so both forms are accepted; each needs the secret to produce.
 */
export async function verifyCallbackHmac(params: URLSearchParams, secret: string): Promise<boolean> {
	const given = (params.get("hmac") ?? "").toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(given)) return false;
	const pairs = [...params.entries()].filter(([k]) => k !== "hmac" && k !== "signature").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const raw = pairs.map(([k, v]) => `${k}=${v}`).join("&");
	const encoded = new URLSearchParams(pairs).toString();
	for (const message of new Set([raw, encoded])) {
		if (timingSafeEqualHex(await hmacHex(secret, message), given)) return true;
	}
	return false;
}

const escapeHtml = (s: string) =>
	s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function page(status: number, rawTitle: string, rawBody: string): Response {
	const title = escapeHtml(rawTitle);
	const body = escapeHtml(rawBody);
	const html = `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
		`<body style="font-family:system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;line-height:1.5">` +
		`<h1 style="font-size:1.3rem">${title}</h1><p>${body}</p></body>`;
	return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

/**
 * The OAuth state is signed rather than stored, so the public /shopify/connect page writes
 * nothing (it can't be used to burn KV writes): "<issued ms>.<uuid>.<hmac>".
 */
export async function makeState(secret: string, now: number): Promise<string> {
	const body = `${now}.${crypto.randomUUID()}`;
	return `${body}.${await hmacHex(secret, `state:${body}`)}`;
}

/** The state's nonce if it is ours, signed, and under 10 minutes old; else null. */
export async function checkState(secret: string, state: string, now: number): Promise<string | null> {
	const m = /^(\d{13})\.([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(state);
	if (!m) return null;
	const issued = Number(m[1]);
	if (now - issued > STATE_MAX_AGE_MS || issued - now > 60 * 1000) return null;
	if (!timingSafeEqualHex(await hmacHex(secret, `state:${m[1]}.${m[2]}`), m[3])) return null;
	return m[2];
}

export async function handleConnect(request: Request, env: ShopifyAuthEnv, now = Date.now()): Promise<Response> {
	const state = await makeState(env.SHOPIFY_CLIENT_SECRET, now);
	const redirectUri = new URL("/shopify/callback", request.url).toString();
	const url = new URL(`https://${shopHost(env)}/admin/oauth/authorize`);
	url.searchParams.set("client_id", env.SHOPIFY_CLIENT_ID);
	url.searchParams.set("scope", SHOPIFY_SCOPES);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("state", state);
	// No grant_options[]=per-user: we want an offline token, not one tied to a staff login.
	return Response.redirect(url.toString(), 302);
}

export async function handleCallback(request: Request, env: ShopifyAuthEnv, now = Date.now()): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const fail = (why: string) => page(400, "Shopify connection failed", `${why} Nothing was saved. Open /shopify/connect to try again.`);

	const shop = params.get("shop") ?? "";
	if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/.test(shop) || shop !== shopHost(env)) return fail("Wrong shop.");
	if (!(await verifyCallbackHmac(params, env.SHOPIFY_CLIENT_SECRET))) return fail("The reply from Shopify wasn't signed correctly.");

	const nonce = await checkState(env.SHOPIFY_CLIENT_SECRET, params.get("state") ?? "", now);
	if (!nonce || (await env.STATE.get(USED_STATE_PREFIX + nonce))) {
		return fail("This approval link has expired or was already used.");
	}
	// Only reached with Shopify's valid signature, so this write can't be triggered by anyone else.
	// Best-effort: KV check-then-put isn't atomic; Shopify's one-time code still stops a real reuse.
	await env.STATE.put(USED_STATE_PREFIX + nonce, "1", { expirationTtl: 3600 });

	const code = params.get("code") ?? "";
	if (!code) return fail("Shopify didn't send an approval code.");

	let stored: StoredToken;
	try {
		stored = toStored(await tokenRequest(env, { code, expiring: "1" }, "code exchange"), now);
	} catch (e) {
		return fail(`${e instanceof Error ? e.message : "The code exchange failed"}.`);
	}
	const missing = missingScopes(stored.scope);
	if (missing.length) return fail(`Shopify didn't grant ${missing.join(", ")}.`);
	await env.STATE.put(TOKEN_KEY, JSON.stringify(stored));
	return page(200, "Connected", "The payouts tool can now read Shopify payouts and orders. You can close this tab.");
}
