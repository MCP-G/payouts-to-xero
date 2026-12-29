import { connectGate } from "./connect-gate";
import { needAPersonCount, reportSummary, runPayouts, type Env, type PayoutsConfig } from "./run";
import { handleEbayCallback, handleEbayConnect } from "./ebay-auth";
import { handleCallback, handleConnect } from "./shopify-auth";
import { handleXeroCallback, handleXeroConnect } from "./xero-auth";

export type { Env, PayoutsConfig } from "./run";

/**
 * The Worker, wired to one business's settings. A deployment's own entry file is two lines:
 *   import { createPayoutsWorker } from "<engine>/worker";
 *   export default createPayoutsWorker({ name: "Acme payouts", mapping: ACME_MAPPING });
 */
export const createPayoutsWorker = (config: PayoutsConfig) => ({
	// Only the six approval pages answer; everything else is 404. The three connect pages ask for
	// CONNECT_PASSWORD, and a callback needs the signed state they hand out. The run report is never served:
	// read it with `wrangler kv key get report:latest`. The logs get only its counts (no ids or amounts).
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (request.method === "GET") {
			if (/^\/(shopify|xero|ebay)\/connect$/.test(pathname)) {
				const stop = await connectGate(request, env);
				if (stop) return stop;
			}
			if (pathname === "/shopify/connect") return handleConnect(request, env);
			if (pathname === "/shopify/callback") return handleCallback(request, env);
			if (pathname === "/xero/connect") return handleXeroConnect(request, env);
			if (pathname === "/xero/callback") return handleXeroCallback(request, env);
			if (pathname === "/ebay/connect") return handleEbayConnect(request, env);
			if (pathname === "/ebay/callback") return handleEbayCallback(request, env);
		}
		return new Response("Not found", { status: 404 });
	},

	// Awaited, so a failed run shows as a failed cron invocation in Cloudflare.
	async scheduled(_event: ScheduledController, env: Env): Promise<void> {
		const report = await runPayouts(env, config);
		console.log(reportSummary(report));
		// An error-level line, so a Cloudflare alert on Worker errors also catches payouts that need a person
		// (including one a crashed run left "pending", which is blocked on every run until someone checks Xero).
		const n = needAPersonCount(report);
		if (n > 0) console.error(`${config.name}: ${n} payout(s) need a person. Read the report: npx wrangler kv key get report:latest --binding STATE --remote`);
	},
});
