// The three /connect pages ask for a password before they start an approval.
//
// Shopify's callback is checked against the configured shop, and Xero's against the configured organisation.
// eBay's reply doesn't say whose account it is, so without this anyone who found the Worker's address could
// connect their own eBay account in place of yours. A callback only works with a signed state, and only a
// connect page hands one out, so guarding the connect pages guards the callbacks too.

import { hmacHex, timingSafeEqualHex } from "./shopify-auth";

export interface ConnectGateEnv {
	/** Worker secret: a long random password (16 characters or more). The browser asks for it; any username will do. */
	CONNECT_PASSWORD?: string;
}

const MIN_LENGTH = 16;
const plain = (status: number, body: string, headers: Record<string, string> = {}) =>
	new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers } });

function givenPassword(request: Request): string | null {
	const m = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(request.headers.get("Authorization") ?? "");
	if (!m) return null;
	try {
		const text = new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
		const colon = text.indexOf(":");
		return colon < 0 ? null : text.slice(colon + 1);
	} catch {
		return null;
	}
}

/** Null when the visitor may go on; otherwise the answer to send. Fails closed when no password is set. */
export async function connectGate(request: Request, env: ConnectGateEnv): Promise<Response | null> {
	const want = env.CONNECT_PASSWORD ?? "";
	if (want.length < MIN_LENGTH) return plain(503, `Set the CONNECT_PASSWORD secret (${MIN_LENGTH} characters or more) before connecting anything.`);
	const given = givenPassword(request);
	// Compared as hashes, so neither the length nor the first wrong character shows in the timing.
	if (given !== null && timingSafeEqualHex(await hmacHex("connect", given), await hmacHex("connect", want))) return null;
	return plain(401, "This page needs the connect password.", { "WWW-Authenticate": 'Basic realm="Payouts", charset="UTF-8"' });
}
