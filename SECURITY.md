# Security

## Reporting a problem

Please report privately, through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Don't open a public issue, and don't include real credentials, payouts or customer data.

Only the latest version on `main` is supported.

## What it protects against

| Risk | What is done |
|---|---|
| Someone finds your Worker's address | Only six sign-in addresses answer, and everything else is 404. The three `/connect` pages ask for `CONNECT_PASSWORD` and stay shut until it's set. The run report is never served. |
| Someone connects their own account in place of yours | Approvals need a signed state that lasts 10 minutes and only a `/connect` page hands out. Shopify's callback must also be for your shop, and Xero's for your organisation. |
| The same payout reaches Xero twice | It is claimed in the ledger before posting, sent with an Idempotency-Key, and looked up in Xero by reference first. |
| Xero's figures differ from ours | Xero's own total and VAT are checked after posting. A difference stops for a person, with the draft's id. |
| Tokens or customer details end up in a log | Tokens are never logged. Only short error codes from Shopify's, eBay's, Amazon's and Xero's sign-in replies are kept. Logs get counts, not amounts. |
| A download link points somewhere else | Amazon's report links must be on AWS, and your token is never sent to them. |

## What it does not protect against

- **Anyone with access to your Cloudflare account.** The sign-in tokens sit in Workers KV, and the report has payout ids, order numbers and amounts.
- **A wrong mapping.** The code checks that the money adds up. It can't tell whether an account or VAT code is right. That's your accountant's job.
- **Someone guessing a weak connect password.** There's no limit on tries, so use a long random one.
