/**
 * Amazon access for the payouts Worker: a private SP-API app, self-authorised by the seller in Seller Central.
 *
 * From Amazon's SP-API docs ("Authorize Private Applications" and "Connect to the SP-API", read 15/12/2026):
 *  - Self-authorising the app ("Authorize app") generates a refresh token for the account; store it securely.
 *    Here it is a Worker secret, AMAZON_REFRESH_TOKEN, set by the owner with `wrangler secret put`; it never goes in code or logs.
 *  - Access tokens: POST https://api.amazon.com/auth/o2/token, form body grant_type=refresh_token,
 *    refresh_token, client_id, client_secret. The reply has access_token and expires_in (typically 3600).
 *  - SP-API calls send the access token in the x-amz-access-token header.
 * Tokens are never logged or shown.
 */

export interface AmazonAuthEnv {
	AMAZON_CLIENT_ID: string;
	AMAZON_CLIENT_SECRET: string;
	AMAZON_REFRESH_TOKEN: string;
	STATE: KVNamespace;
}

export const AMAZON_TOKEN_KEY = "amazon:access";
const TOKEN = "https://api.amazon.com/auth/o2/token";
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

type Fetch = typeof fetch;

/** A usable SP-API access token: the cached one, or a new one from the refresh token. */
export async function getAmazonAccessToken(env: AmazonAuthEnv, f: Fetch = fetch, now = Date.now()): Promise<string> {
	if (!env.AMAZON_CLIENT_ID || !env.AMAZON_CLIENT_SECRET || !env.AMAZON_REFRESH_TOKEN) {
		throw new Error("Amazon isn't set up: the client ID, client secret and refresh token are Worker secrets (see README).");
	}
	const cached = await env.STATE.get<{ access_token: string; expires_at: number }>(AMAZON_TOKEN_KEY, "json");
	if (cached && cached.expires_at - now > REFRESH_MARGIN_MS) return cached.access_token;

	const res = await f(TOKEN, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", Accept: "application/json" },
		body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: env.AMAZON_REFRESH_TOKEN, client_id: env.AMAZON_CLIENT_ID, client_secret: env.AMAZON_CLIENT_SECRET }),
	});
	if (!res.ok) {
		let code = "";
		try {
			const b = (await res.json()) as { error?: unknown };
			if (typeof b.error === "string" && /^[a-z_]{1,64}$/.test(b.error)) code = `: ${b.error}`;
		} catch {}
		const hint = code === ": invalid_grant" ? " (authorise the app again in Seller Central and replace AMAZON_REFRESH_TOKEN)" : "";
		throw new Error(`Amazon sign-in failed (${res.status}${code})${hint}`);
	}
	const r = (await res.json()) as { access_token?: string; expires_in?: number };
	if (!r.access_token || !r.expires_in) throw new Error("Amazon's sign-in reply had no access token.");
	// Only a cache: if saving fails, this run still has the token and the next run asks again.
	try {
		await env.STATE.put(AMAZON_TOKEN_KEY, JSON.stringify({ access_token: r.access_token, expires_at: now + r.expires_in * 1000 }), { expirationTtl: Math.max(60, r.expires_in) });
	} catch (e) {
		console.log(`Amazon: couldn't cache the access token (${e instanceof Error ? e.message : "KV error"}); the next run asks again.`);
	}
	return r.access_token;
}
