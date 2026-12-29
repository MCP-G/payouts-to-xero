/**
 * Xero access for the payouts Worker. Two ways, chosen by XERO_AUTH (the owner chooses; see README.md):
 *
 *  - "code": a standard Xero app. The owner opens <worker>/xero/connect once and approves; the Worker keeps the
 *    token pair in KV and refreshes it (Xero rotates the refresh token on every use).
 *  - "client_credentials": a Xero custom connection (one organisation, no approval screen, paid).
 *
 * Either way the Worker only ever talks to the organisation in XERO_TENANT_ID, and checks it.
 * Scopes come from XERO_SCOPES (copied from the Xero app's settings), never guessed here.
 * Tokens are never logged or shown.
 */

import { checkState, makeState, page } from "./shopify-auth";

export interface XeroAuthEnv {
	XERO_AUTH: string; // "code" | "client_credentials"
	XERO_CLIENT_ID: string;
	XERO_CLIENT_SECRET: string;
	XERO_TENANT_ID: string;
	XERO_SCOPES: string;
	STATE: KVNamespace;
}

export const XERO_TOKEN_KEY = "xero:token";
const USED_STATE_PREFIX = "xero:state-used:";
const AUTHORIZE = "https://login.xero.com/identity/connect/authorize";
const TOKEN = "https://identity.xero.com/connect/token";
const CONNECTIONS = "https://api.xero.com/connections";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface XeroStoredToken {
	access_token: string;
	refresh_token?: string;
	/** Epoch ms. */
	expires_at: number;
}

type Fetch = typeof fetch;

/** `firstApproval`: XERO_TENANT_ID may still be empty, because the first approval is what shows it to the owner. */
function checkConfig(env: XeroAuthEnv, firstApproval = false) {
	if (env.XERO_AUTH !== "code" && env.XERO_AUTH !== "client_credentials") throw new Error('XERO_AUTH must be "code" or "client_credentials".');
	if (!env.XERO_SCOPES.trim()) throw new Error("XERO_SCOPES is empty: copy the scopes from the Xero app's settings into wrangler.toml.");
	if (!(firstApproval && !env.XERO_TENANT_ID) && !/^[0-9a-f-]{36}$/.test(env.XERO_TENANT_ID)) throw new Error("XERO_TENANT_ID is not set.");
	if (!env.XERO_CLIENT_ID || !env.XERO_CLIENT_SECRET) throw new Error("The Xero client ID and secret aren't set (Worker secrets).");
}

/** Only a short OAuth error code from Xero, never the rest of its reply. */
async function xeroReason(res: Response): Promise<string> {
	try {
		const body = (await res.json()) as { error?: unknown };
		return typeof body.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? `: ${body.error}` : "";
	} catch {
		return "";
	}
}

async function tokenRequest(env: XeroAuthEnv, params: Record<string, string>, what: string, f: Fetch): Promise<XeroStoredToken> {
	const res = await f(TOKEN, {
		method: "POST",
		headers: {
			Authorization: `Basic ${btoa(`${env.XERO_CLIENT_ID}:${env.XERO_CLIENT_SECRET}`)}`,
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: new URLSearchParams(params),
	});
	if (!res.ok) throw new Error(`Xero ${what} failed (${res.status}${await xeroReason(res)})`);
	const r = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
	if (!r.access_token || !r.expires_in) throw new Error(`Xero ${what} reply had no access token.`);
	return { access_token: r.access_token, refresh_token: r.refresh_token, expires_at: Date.now() + r.expires_in * 1000 };
}

async function listTenants(accessToken: string, f: Fetch): Promise<{ tenantId?: string; tenantName?: string }[]> {
	const res = await f(CONNECTIONS, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
	if (!res.ok) throw new Error(`Couldn't list Xero connections (${res.status}).`);
	return (await res.json()) as { tenantId?: string; tenantName?: string }[];
}

/** The organisations this token can reach must include ours. */
async function checkTenant(env: XeroAuthEnv, accessToken: string, f: Fetch): Promise<void> {
	const list = await listTenants(accessToken, f);
	if (!list.some((c) => c.tenantId === env.XERO_TENANT_ID)) throw new Error("This Xero approval doesn't include the organisation in XERO_TENANT_ID.");
}

/** A usable Xero access token, refreshed or fetched when needed. Throws a plain-English error otherwise. */
// Concurrency: nothing locks the refresh. That's safe here because the only caller is the once-a-day cron
// (no route runs the payouts by hand), so two refreshes never race. If a manual trigger is ever added,
// it must not overlap the cron: Xero rotates the refresh token, and the loser of a race would need a reconnect.
export async function getXeroAccessToken(env: XeroAuthEnv, connectUrl: string, f: Fetch = fetch, now = Date.now()): Promise<string> {
	checkConfig(env);
	const stored = await env.STATE.get<XeroStoredToken>(XERO_TOKEN_KEY, "json");
	if (stored && stored.expires_at - now > REFRESH_MARGIN_MS) return stored.access_token;

	let fresh: XeroStoredToken;
	if (env.XERO_AUTH === "client_credentials") {
		fresh = await tokenRequest(env, { grant_type: "client_credentials", scope: env.XERO_SCOPES }, "custom connection sign-in", f);
	} else {
		const reconnect = (why: string) => new Error(`Xero not connected (${why}): open ${connectUrl} while logged in to Xero`);
		if (!stored?.refresh_token) throw reconnect("no token yet");
		try {
			fresh = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: stored.refresh_token }, "token refresh", f);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			if (/\binvalid_grant\b/.test(msg)) throw reconnect("refresh refused");
			throw e; // network or 5xx: keep the stored pair; the next run retries
		}
		if (!fresh.refresh_token) throw new Error("Xero's refresh reply had no new refresh token.");
	}
	try {
		await env.STATE.put(XERO_TOKEN_KEY, JSON.stringify(fresh));
	} catch (e) {
		// Fail closed: Xero has already rotated the refresh token, so this run does nothing rather than
		// carry on with a pair we can't keep. Xero lets the previous refresh token be reused briefly.
		throw new Error(`couldn't save the refreshed Xero token (${e instanceof Error ? e.message : String(e)}); nothing done this run`);
	}
	return fresh.access_token;
}

// ---- One-time approval for XERO_AUTH = "code": /xero/connect and /xero/callback ----

export async function handleXeroConnect(request: Request, env: XeroAuthEnv, now = Date.now()): Promise<Response> {
	try {
		checkConfig(env, true);
	} catch (e) {
		return page(500, "Xero isn't set up yet", e instanceof Error ? e.message : "Configuration missing.");
	}
	if (env.XERO_AUTH !== "code") return page(400, "Not needed", "This Worker uses a Xero custom connection: there is nothing to approve.");
	const url = new URL(AUTHORIZE);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", env.XERO_CLIENT_ID);
	url.searchParams.set("redirect_uri", new URL("/xero/callback", request.url).toString());
	url.searchParams.set("scope", env.XERO_SCOPES);
	url.searchParams.set("state", await makeState(env.XERO_CLIENT_SECRET, now));
	return Response.redirect(url.toString(), 302);
}

export async function handleXeroCallback(request: Request, env: XeroAuthEnv, f: Fetch = fetch, now = Date.now()): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const fail = (why: string) => page(400, "Xero connection failed", `${why} Nothing was saved. Open /xero/connect to try again.`);
	try {
		checkConfig(env, true);
	} catch (e) {
		return fail(e instanceof Error ? e.message : "Configuration missing.");
	}
	if (params.get("error")) return fail("Xero didn't approve the connection.");

	// The signed state proves we started this approval (Xero doesn't sign its callback, unlike Shopify).
	const nonce = await checkState(env.XERO_CLIENT_SECRET, params.get("state") ?? "", now);
	if (!nonce || (await env.STATE.get(USED_STATE_PREFIX + nonce))) return fail("This approval link has expired or was already used.");
	// Best-effort replay guard: KV check-then-put isn't atomic, so two callbacks in the same instant could
	// both pass. The signed, 10-minute state and Xero's one-time code still stop any real reuse.
	await env.STATE.put(USED_STATE_PREFIX + nonce, "1", { expirationTtl: 3600 });

	const code = params.get("code") ?? "";
	if (!code) return fail("Xero didn't send an approval code.");
	let token: XeroStoredToken;
	try {
		token = await tokenRequest(env, { grant_type: "authorization_code", code, redirect_uri: new URL("/xero/callback", request.url).toString() }, "code exchange", f);
		if (!token.refresh_token) throw new Error("Xero gave no refresh token: XERO_SCOPES must include offline_access.");
		if (!env.XERO_TENANT_ID) {
			// First approval: show the ids so the owner can pick one. No token is kept until one is set.
			const found = (await listTenants(token.access_token, f)).map((t) => `${t.tenantName ?? "Unnamed organisation"}: ${t.tenantId ?? "no id"}`);
			return page(200, "One more step", `Copy your organisation's id into XERO_TENANT_ID, deploy, then open /xero/connect again. ${found.join("; ") || "Xero listed no organisations."}. Nothing was saved.`);
		}
		await checkTenant(env, token.access_token, f);
	} catch (e) {
		return fail(`${e instanceof Error ? e.message : "The code exchange failed"}.`);
	}
	await env.STATE.put(XERO_TOKEN_KEY, JSON.stringify(token));
	return page(200, "Connected", "The payouts tool can now create draft invoices in Xero. You can close this tab.");
}
