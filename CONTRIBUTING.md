# Contributing

**Bug reports are very welcome. Code contributions aren't open yet**, because the licence terms for them haven't been settled. Please open an issue first rather than a pull request.

The most useful things to send:

- A kind of payout line that a reader gets wrong or doesn't know, with a link to Shopify's, eBay's or Amazon's own documentation.
- The date format or summary row of a real Amazon UK settlement report. That's the main thing still to confirm.
- A case where Xero's VAT rounding differs from ours, as made-up figures that show it.

**Never include real data**: no customer details, order numbers, payout ids, account codes, keys or tokens. Change the figures before you post them.

Found a security problem? See [SECURITY.md](SECURITY.md).

## Rules the code keeps

- Every money rule has a test, on made-up data. Amounts are whole pence.
- Anything the code doesn't recognise stops for a person. It never guesses.
- No business's own mapping, payouts or account codes go in this repository.
- `npm ci && npm run typecheck && npm test` must pass.
