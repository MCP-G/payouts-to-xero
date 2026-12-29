# Payouts to Xero

**Your shop gets paid £86.44. Which sales, fees, refunds and VAT was that?** This turns each Shopify, eBay and Amazon payout into one **draft** Xero invoice that matches the bank deposit to the penny, or tells you exactly why it can't.

It runs once a day on your own Cloudflare account. No subscription, and no shoppers' details in your accounts.

> [!WARNING]
> **This is early. It has never handled a real payout.** Everything so far is tested on made-up data, in the shapes Shopify, eBay, Amazon and Xero document. Before we rely on it ourselves, we want two months of our own payouts matching to the penny and an accountant's check of the mapping. Use it to look, not to file.

## See it work in a minute

No accounts or keys needed, just Node 22:

```bash
git clone https://github.com/MCP-G/payouts-to-xero.git && cd payouts-to-xero && npm ci && npm run demo
```

The demo has three made-up payouts. One is fine, one is a penny out, and one has a line nobody has set a rule for:

```text
Demo payouts: dry run (nothing sent to Xero), 2027-01-17 06:00 UTC
Payouts since 2027-01-12: Shopify 3 found, 0 already in Xero.
Would post 1 · posted 0 · skipped 0 · need a person 2

WOULD POST SHOPIFY-1001 (2027-01-12 to 2027-01-13): invoice £86.44 (VAT £14.77)
    D-FEES         NONE           £-2.19  Shopify Payments fees (charge:fee)
    D-SALES        OUTPUT2       £-24.36  Shopify refunds (refund:products)
    D-SALES        OUTPUT2       £108.00  Shopify sales (charge:products)
    D-SHIP         OUTPUT2         £4.99  Shopify shipping (charge:shipping)

NEEDS A PERSON shopify:1002:
    - Does not balance: lines total £29.25, deposit £29.24, off by £0.01.

NEEDS A PERSON shopify:1003:
    - No mapping for: "other:RESERVED_FUNDS".
```

## How it works

```mermaid
flowchart LR
  S["Shopify payouts"] --> R["Readers"]
  E["eBay payouts"] --> R
  A["Amazon settlements"] --> R
  R -->|one common shape| C{"Adds up?<br>Every line has a rule?<br>Not posted before?"}
  M["Your mapping:<br>accounts and VAT codes"] --> C
  C -->|yes| X["One draft in Xero"]
  C -->|no| P["A person, with the reason"]
```

| Part | What it does |
|---|---|
| [`readers/`](readers) | Turns each channel's payout into the same shape: a list of lines that add up to the deposit. A new channel needs a new reader, not new money logic. |
| Your mapping | Says which Xero account and VAT code each kind of line goes to. It's your accounting, so it lives in your own private code. There's an [example](examples/uk-demo/mapping.ts) to start from. |
| [`core/`](core) | Checks the payout, builds the Xero document, and remembers what's been posted. |
| [`worker/`](worker) | Runs it every morning and leaves a plain-English report. |

## Ground rules

1. **Plain code decides every number.** No AI picks an amount, an account or a VAT code.
2. **It balances to the penny, or it stops.** Amounts are whole pence, never decimals that drift.
3. **Drafts only.** Nothing is approved in Xero for you, and nothing is posted at all while your mapping is marked `draft`.
4. **Never twice.** Each payout is claimed in a ledger before it's posted, and Xero is searched for it first. If a run crashes halfway, that payout waits for a person instead of being retried.
5. **No shoppers in Xero.** Each payout goes against one contact per channel, such as "Shopify". Names and addresses are never copied or stored.

## Channels

| Channel | Where the figures come from | Status |
|---|---|---|
| Shopify Payments | Admin GraphQL API: payouts, balance transactions, orders | Built, not yet tried on a real payout. Its queries were checked against a live store's schema. Refunds that include delivery stop for a person |
| eBay | Finances API for payouts, Fulfillment API for postage | Built, not yet tried on a real payout |
| Amazon UK | SP-API settlement report | Built, not yet tried on a real report. The date format and some line names are unconfirmed, so anything unexpected stops for a person |

Pounds only for now.

## Setting it up

You need a Cloudflare account, Node 22, and your own developer apps for Shopify and Xero, plus eBay and Amazon if you use them. Start with `MODE = "dry-run"`, which only writes the report.

<details>
<summary><b>Step by step</b></summary>

Run the `wrangler` commands from your own folder, where your `wrangler.toml` is.

1. **Copy the example.** Copy `examples/uk-demo/` within your clone, rename the mapping, and set every rule with your accountant. Keep `status: "draft"` until they've checked it. Keep your copy private.

2. **Create the storage**, then paste both ids into `wrangler.toml`:

   ```bash
   npx wrangler kv namespace create payouts-state
   ```

   ```bash
   npx wrangler d1 create payouts
   ```

   ```bash
   npx wrangler d1 migrations apply payouts --remote
   ```

3. **Make the apps.**
   - **Shopify:** Admin API scopes `read_shopify_payments` and `read_orders`, redirect URL `<worker URL>/shopify/callback`.
   - **Xero:** a standard app (`XERO_AUTH = "code"`), redirect URL `<worker URL>/xero/callback`. Put its scopes in `XERO_SCOPES`, including `offline_access`. A paid custom connection works too (`XERO_AUTH = "client_credentials"`).

4. **Set the secrets.** Each command asks for the value, so it never goes in a file. Make up a long random `CONNECT_PASSWORD` of 16 characters or more. It stops strangers using your sign-in pages.

   ```bash
   npx wrangler secret put CONNECT_PASSWORD
   ```

   Do the same for `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET`.

5. **Deploy** with `npx wrangler deploy`, put the Worker's address in `SELF_URL`, and deploy again.

6. **Connect.** Open `<worker URL>/shopify/connect`, enter any username and your connect password, and approve. Do the same at `/xero/connect`. The first time, Xero's page shows your organisation's id: put it in `XERO_TENANT_ID`, deploy, and connect once more.

**eBay:** you need a production keyset and an RuName whose accept URL is `<worker URL>/ebay/callback`. Put the RuName in `EBAY_RUNAME`, set the secrets `EBAY_CLIENT_ID` and `EBAY_CLIENT_SECRET`, set `EBAY_ENABLED = "yes"`, then approve at `/ebay/connect`. The approval lasts about 18 months, and the report warns you 30 days before it runs out.

**Amazon:** you need a private SP-API app with the Finance and Accounting role, authorised for your own account in Seller Central. Set the secrets `AMAZON_CLIENT_ID`, `AMAZON_CLIENT_SECRET` and `AMAZON_REFRESH_TOKEN`, and set `AMAZON_ENABLED = "yes"`. Amazon keeps these reports for 90 days, so older ones can't be read.

</details>

**Read the latest report:**

```bash
npx wrangler kv key get report:latest --binding STATE --remote
```

When a payout needs a person, the Worker also logs an error line, so a Cloudflare alert on Worker errors will tell you.

## Is it a replacement for A2X or Link My Books?

Not today. Those are finished products with support, and this is an engine you host and check yourself. It suits you if you're comfortable with code and want to see how every figure was reached.

## Contributing and security

Bug reports are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). For anything sensitive, see [SECURITY.md](SECURITY.md).

## Licence

Copyright (C) 2026 Green and Home Limited. [AGPL-3.0-only](LICENSE): you may run, change and share it. If you offer a changed version to others as a service, you must publish your changes under the same licence.

It comes with no warranty, and it isn't accounting or tax advice. Shopify, eBay, Amazon, Xero, Cloudflare, A2X and Link My Books are trade marks of their owners. This project isn't affiliated with or endorsed by any of them.
