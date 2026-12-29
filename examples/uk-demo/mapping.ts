// An EXAMPLE mapping, so the engine has something to run against in tests and demos. It is NOT advice:
// the account codes are placeholders (D-...), the VAT codes are only there to exercise the code, and every
// rule must be set and checked by your own accountant. Live posting refuses it anyway, because it is a draft.
//
// The codes on the left are the line names the readers produce. Amazon has many more than the few shown:
// a dry run on your own settlements lists every one you need a rule for.

import type { Mapping, MappingRule } from "../../core";

const proposed = (account: string, taxType: MappingRule["taxType"], label: string): MappingRule =>
	({ account, taxType, label, confidence: "proposed" });
const unclear = (account: string, taxType: MappingRule["taxType"], label: string, note: string): MappingRule =>
	({ account, taxType, label, confidence: "unclear", note });
const ASK = "Example only: ask your accountant how this should be treated.";

export const DEMO_MAPPING: Mapping = {
	status: "draft",
	approvedBy: null,
	accountantCheckedOn: null,
	accountsToCreate: [],
	channels: {
		amazon: {
			contact: "Amazon.co.uk",
			currency: "GBP",
			rules: {
				"Principal GB (Order ItemPrice)": proposed("D-SALES", "OUTPUT2", "Amazon sales"),
				"Shipping GB (Order ItemPrice)": proposed("D-SHIP", "OUTPUT2", "Amazon shipping"),
				"Principal GB (Refund ItemPrice)": proposed("D-REFUND", "OUTPUT2", "Amazon refunds"),
				"Commission (Order ItemFees)": unclear("D-FEES", "INPUT2", "Amazon seller fees", ASK),
				"Subscription Fee (other-transaction)": unclear("D-FEES", "INPUT2", "Amazon seller fees", ASK),
			},
		},
		shopify: {
			contact: "Shopify",
			currency: "GBP",
			rules: {
				"charge:products": proposed("D-SALES", "OUTPUT2", "Shopify sales"),
				"charge:shipping": proposed("D-SHIP", "OUTPUT2", "Shopify shipping"),
				"charge:fee": proposed("D-FEES", "NONE", "Shopify Payments fees"),
				"refund:products": proposed("D-SALES", "OUTPUT2", "Shopify refunds"),
				"refund:shipping": proposed("D-SHIP", "OUTPUT2", "Shopify refunds"),
				"refund:fee": proposed("D-FEES", "NONE", "Shopify Payments fees"),
				"gift_card:sold": proposed("D-GIFTCARD", "NONE", "Gift cards sold"),
				"gift_card:refunded": proposed("D-GIFTCARD", "NONE", "Gift cards refunded"),
				"dispute:amount": unclear("D-SALES", "OUTPUT2", "Shopify chargebacks", ASK),
				"dispute:fee": proposed("D-FEES", "NONE", "Shopify Payments fees"),
				"adjustment": unclear("D-ADJUST", "NONE", "Shopify adjustments", ASK),
			},
		},
		ebay: {
			contact: "eBay",
			currency: "GBP",
			rules: {
				"SALE:item": proposed("D-SALES", "OUTPUT2", "eBay sales"),
				"SALE:postage": proposed("D-SHIP", "OUTPUT2", "eBay postage"),
				"SALE:fees": unclear("D-FEES", "INPUT2", "eBay selling fees", ASK),
				"REFUND": proposed("D-SALES", "OUTPUT2", "eBay refunds"),
				"SHIPPING_LABEL": unclear("D-POSTAGE", "INPUT2", "eBay postage labels", ASK),
				"NON_SALE_CHARGE": unclear("D-FEES", "INPUT2", "eBay other fees", ASK),
				"DISPUTE": unclear("D-SALES", "OUTPUT2", "eBay disputes", ASK),
				"CREDIT": proposed("D-FEES", "NONE", "eBay credits"),
				"ADJUSTMENT": unclear("D-ADJUST", "NONE", "eBay adjustments", ASK),
				"PAYOUT:express_fee": unclear("D-FEES", "INPUT2", "eBay express payout fee", ASK),
			},
		},
	},
};
