/**
 * eBay access for the payouts Worker: the owner opens <worker>/ebay/connect once, signs in to eBay and approves;
 * the Worker keeps the token pair in KV and refreshes the access token as needed.
 *
 * From eBay's "Authorization" guide (read 15/12/2026):
 *  - consent: GET https://auth.ebay.com/oauth2/authorize with client_id, redirect_uri, response_type=code,
 *    scope and state. redirect_uri is not a URL but the app's RuName, which eBay maps to an accept URL
 *    (set it to <worker>/ebay/callback in the eBay developer portal).
 *  - tokens: POST https://api.ebay.com/identity/v1/oauth2/token with Basic auth (client id:secret), form body.
 *    The code grant sends grant_type=authorization_code, code, redirect_uri=<RuName>; it returns an access
 *    token (expires_in 7200) and a refresh token (refresh_token_expires_in 47304000, about 18 months).
 *    The refresh sends grant_type=refresh_token, refresh_token, scope (equal to or a subset of the consent).
 * Scopes, from eBay's OpenAPI specs: sell.finances (payouts) and sell.fulfillment.readonly (orders), nothing else.
 * Tokens are never logged or shown.
 */

import { checkState, makeState, page } from "./shopify-auth";

export interface EbayAuthEnv {
	EBAY_CLIENT_ID: string;
	EBAY_CLIENT_SECRET: string;
	/** The app's RuName from the eBay developer portal (not a secret). */
	EBAY_RUNAME: string;
	STATE: KVNamespace;
}

export const EBAY_TOKEN_KEY = "ebay:token";
export const EBAY_SCOPES = ["https://api.ebay.com/oauth/api_scope/sell.finances", "https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly"].join(" ");
const USED_STATE_PREFIX = "ebay:state-used:";
const AUTHORIZE = "https://auth.ebay.com/oauth2/authorize";
const TOKEN = "https://api.ebay.com/identity/v1/oauth2/token";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface EbayStoredToken {
	access_token: string;
	refresh_token: string;
	/** Epoch ms. */
	expires_at: number;
	/** Epoch ms. eBay warns 7 days before; the report says so 30 days before. */
	refresh_expires_at: number;
}

type Fetch = typeof fetch;

function checkConfig(env: EbayAuthEnv) {
	if (!env.EBAY_CLIENT_ID || !env.EBAY_CLIENT_SECRET) throw new Error("The eBay client ID and secret aren't set (Worker secrets).");
	if (!/^[A-Za-z0-9_-]{1,255}$/.test(env.EBAY_RUNAME ?? "")) throw new Error("EBAY_RUNAME isn't set: copy the RuName from the eBay developer portal into wrangler.toml.");
}

/** Only a short OAuth error code from eBay, never the rest of its reply. */
async function ebayReason(res: Response): Promise<string> {
	try {
		const body = (await res.json()) as { error?: unknown };
		return typeof body.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? `: ${body.error}` : "";
	} catch {
		return "";
	}
}

async function tokenRequest(env: EbayAuthEnv, params: Record<string, string>, what: string, f: Fetch) {
	const res = await f(TOKEN, {
		method: "POST",
		headers: {
			Authorization: `Basic ${btoa(`${env.EBAY_CLIENT_ID}:${env.EBAY_CLIENT_SECRET}`)}`,
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: new URLSearchParams(params),
	});
	if (!res.ok) throw new Error(`eBay ${what} failed (${res.status}${await ebayReason(res)})`);
	const r = (await res.json()) as { access_token?: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number };
	if (!r.access_token || !r.expires_in) throw new Error(`eBay ${what} reply had no access token.`);
	return r as { access_token: string; expires_in: number; refresh_token?: string; refresh_token_expires_in?: number };
}

/**
 * A usable eBay access token, refreshed when needed. Throws a plain-English "reconnect" error otherwise.
 * Concurrency: nothing locks the refresh. That's safe because the only caller is the once-a-day cron, and
 * eBay keeps the same refresh token on refresh (if it ever sends a new one, that one is stored).
 */
export async function getEbayAccessToken(env: EbayAuthEnv, connectUrl: string, f: Fetch = fetch, now = Date.now()): Promise<string> {
	checkConfig(env);
	const reconnect = (why: string) => new Error(`eBay not connected (${why}): open ${connectUrl} while logged in to eBay`);
	const stored = await env.STATE.get<EbayStoredToken>(EBAY_TOKEN_KEY, "json");
	if (!stored) throw reconnect("no token yet");
	if (stored.expires_at - now > REFRESH_MARGIN_MS) return stored.access_token;
	if (stored.refresh_expires_at <= now) throw reconnect("the 18-month approval has run out");

	let r: Awaited<ReturnType<typeof tokenRequest>>;
	try {
		r = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: stored.refresh_token, scope: EBAY_SCOPES }, "token refresh", f);
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (/\binvalid_grant\b/.test(msg)) throw reconnect("refresh refused");
		throw e;
	}
	// eBay keeps the same refresh token; take a new one only if it sends one.
	const fresh: EbayStoredToken = {
		access_token: r.access_token,
		expires_at: now + r.expires_in * 1000,
		refresh_token: r.refresh_token ?? stored.refresh_token,
		refresh_expires_at: r.refresh_token && r.refresh_token_expires_in ? now + r.refresh_token_expires_in * 1000 : stored.refresh_expires_at,
	};
	await env.STATE.put(EBAY_TOKEN_KEY, JSON.stringify(fresh));
	return fresh.access_token;
}

/** Days until the 18-month approval runs out, for the report. Null if not connected. */
export async function ebayApprovalDaysLeft(env: EbayAuthEnv, now = Date.now()): Promise<number | null> {
	const stored = await env.STATE.get<EbayStoredToken>(EBAY_TOKEN_KEY, "json");
	return stored ? Math.floor((stored.refresh_expires_at - now) / 86_400_000) : null;
}

// ---- One-time approval: /ebay/connect and /ebay/callback ----

export async function handleEbayConnect(_request: Request, env: EbayAuthEnv, now = Date.now()): Promise<Response> {
	try {
		checkConfig(env);
	} catch (e) {
		return page(500, "eBay isn't set up yet", e instanceof Error ? e.message : "Configuration missing.");
	}
	const q = new URLSearchParams({
		client_id: env.EBAY_CLIENT_ID,
		redirect_uri: env.EBAY_RUNAME,
		response_type: "code",
		scope: EBAY_SCOPES,
		// Signed with the client secret, as for Shopify and Xero: it never leaves the Worker.
		state: await makeState(env.EBAY_CLIENT_SECRET, now),
	});
	return Response.redirect(`${AUTHORIZE}?${q}`, 302);
}

export async function handleEbayCallback(request: Request, env: EbayAuthEnv, f: Fetch = fetch, now = Date.now()): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const fail = (why: string) => page(400, "eBay connection failed", `${why} Nothing was saved. Open /ebay/connect to try again.`);
	try {
		checkConfig(env);
	} catch (e) {
		return fail(e instanceof Error ? e.message : "Configuration missing.");
	}
	if (params.get("error")) return fail("eBay didn't approve the connection.");

	// eBay doesn't sign its callback: the signed, 10-minute state proves we started this approval.
	const nonce = await checkState(env.EBAY_CLIENT_SECRET, params.get("state") ?? "", now);
	if (!nonce || (await env.STATE.get(USED_STATE_PREFIX + nonce))) return fail("This approval link has expired or was already used.");
	// Best-effort replay guard (KV check-then-put isn't atomic); eBay's one-time code stops a real reuse.
	await env.STATE.put(USED_STATE_PREFIX + nonce, "1", { expirationTtl: 3600 });

	const code = params.get("code") ?? "";
	if (!code) return fail("eBay didn't send an approval code.");
	let token: EbayStoredToken;
	// If the exchange fails, free this approval's state again, so a retry needn't start from /ebay/connect.
	const release = () => env.STATE.delete(USED_STATE_PREFIX + nonce).catch(() => {});
	try {
		const r = await tokenRequest(env, { grant_type: "authorization_code", code, redirect_uri: env.EBAY_RUNAME }, "code exchange", f);
		if (!r.refresh_token || !r.refresh_token_expires_in) throw new Error("eBay gave no refresh token");
		token = { access_token: r.access_token, expires_at: now + r.expires_in * 1000, refresh_token: r.refresh_token, refresh_expires_at: now + r.refresh_token_expires_in * 1000 };
	} catch (e) {
		await release();
		return fail(`${e instanceof Error ? e.message : "The code exchange failed"}.`);
	}
	await env.STATE.put(EBAY_TOKEN_KEY, JSON.stringify(token));
	return page(200, "Connected", "The payouts tool can now read eBay payouts and orders. You can close this tab.");
}
