# For coding agents

- `npm ci && npm run typecheck && npm test` before you say anything works. `npm run demo` shows a report.
- Money is whole pence (`core/money.ts`). No floats, and no rounding outside that file.
- Fail closed: a payout that doesn't balance, or has a line with no rule, stops for a person. Never add a default account or VAT code.
- `core/` and `readers/` make no network calls. The caller passes them in, and tests replay made-up answers.
- Take API facts from Shopify's, eBay's, Amazon's or Xero's documentation, and note the source and date beside the code.
- No real payouts, order numbers, account codes, names, keys or tokens anywhere, tests included.
