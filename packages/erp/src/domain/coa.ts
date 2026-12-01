/**
 * Starter chart of accounts + default tax rates per country, seeded at first run. Plain names a small business
 * owner recognises. Codes are stable keys referenced by posting defaults (SYSTEM_ACCOUNTS).
 */
import type { AccountSubtype, AccountType, CashFlowCategory } from "./ledger.ts";

export interface AccountTemplate {
  code: string;
  name: string;
  type: AccountType;
  subtype: AccountSubtype;
  cashFlowCategory?: CashFlowCategory;
  system?: boolean; // used by posting rules; can be renamed, not deleted
}

export const BASE_ACCOUNTS: readonly AccountTemplate[] = [
  { code: "1000", name: "Bank account", type: "asset", subtype: "bank", system: true },
  { code: "1050", name: "Cash", type: "asset", subtype: "cash" },
  { code: "1100", name: "Money owed by customers", type: "asset", subtype: "ar", system: true },
  { code: "1200", name: "Inventory", type: "asset", subtype: "inventory", system: true },
  { code: "1500", name: "Equipment", type: "asset", subtype: "other", cashFlowCategory: "investing" },
  { code: "2000", name: "Money owed to suppliers", type: "liability", subtype: "ap", system: true },
  { code: "2100", name: "Sales tax", type: "liability", subtype: "tax", system: true },
  { code: "2150", name: "Goods received, not yet billed", type: "liability", subtype: "clearing", system: true },
  { code: "2200", name: "Wages payable", type: "liability", subtype: "wages", system: true },
  { code: "2210", name: "Payroll deductions payable", type: "liability", subtype: "wages", system: true },
  { code: "2500", name: "Loans", type: "liability", subtype: "other", cashFlowCategory: "financing" },
  { code: "3000", name: "Owner's capital", type: "equity", subtype: "other", cashFlowCategory: "financing" },
  { code: "3100", name: "Owner's drawings", type: "equity", subtype: "other", cashFlowCategory: "financing" },
  { code: "3900", name: "Opening balances", type: "equity", subtype: "retained", system: true },
  { code: "4000", name: "Sales", type: "income", subtype: "other", system: true },
  { code: "4100", name: "Services", type: "income", subtype: "other" },
  { code: "4900", name: "Other income", type: "income", subtype: "other" },
  { code: "5000", name: "Cost of goods sold", type: "expense", subtype: "cogs", system: true },
  { code: "5100", name: "Stock adjustments", type: "expense", subtype: "cogs", system: true },
  { code: "6000", name: "Wages and salaries", type: "expense", subtype: "wages", system: true },
  { code: "6050", name: "Employer payroll costs", type: "expense", subtype: "wages", system: true },
  { code: "6100", name: "Rent", type: "expense", subtype: "other" },
  { code: "6200", name: "Software and subscriptions", type: "expense", subtype: "other" },
  { code: "6300", name: "Advertising and marketing", type: "expense", subtype: "other" },
  { code: "6400", name: "Travel", type: "expense", subtype: "other" },
  { code: "6450", name: "Meals and entertainment", type: "expense", subtype: "other" },
  { code: "6500", name: "Office supplies", type: "expense", subtype: "other" },
  { code: "6600", name: "Professional fees", type: "expense", subtype: "other" },
  { code: "6700", name: "Bank fees", type: "expense", subtype: "other" },
  { code: "6800", name: "Utilities and phone", type: "expense", subtype: "other" },
  { code: "6900", name: "Insurance", type: "expense", subtype: "other" },
  { code: "7000", name: "Exchange gains and losses", type: "expense", subtype: "fx", system: true },
  { code: "7900", name: "Other expenses", type: "expense", subtype: "other" },
];

/** Posting defaults by role -> account code. */
export const SYSTEM_ACCOUNTS = {
  bank: "1000",
  receivable: "1100",
  inventory: "1200",
  payable: "2000",
  salesTax: "2100",
  goodsReceivedClearing: "2150",
  wagesPayable: "2200",
  deductionsPayable: "2210",
  openingBalances: "3900",
  sales: "4000",
  cogs: "5000",
  stockAdjustments: "5100",
  wages: "6000",
  employerCosts: "6050",
  fxGainLoss: "7000",
} as const;

export interface TaxRateTemplate {
  key: string;
  name: string;
  components: { key: string; name: string; ratePercent: number }[];
}

export interface CountryPack {
  country: string; // ISO 3166-1 alpha-2, "XX" = generic
  currency: string;
  fiscalYearStartMonth: number;
  pricesIncludeTax: boolean;
  taxRates: TaxRateTemplate[];
}

const one = (key: string, name: string, ratePercent: number): TaxRateTemplate => ({ key, name, components: [{ key, name, ratePercent }] });

export const COUNTRY_PACKS: Readonly<Record<string, CountryPack>> = {
  CA: {
    country: "CA", currency: "CAD", fiscalYearStartMonth: 1, pricesIncludeTax: false,
    taxRates: [
      one("gst", "GST 5%", 5),
      one("hst_on", "HST 13% (ON)", 13),
      one("hst_15", "HST 15% (NB, NL, NS, PE)", 15),
      { key: "gst_qst", name: "GST + QST (QC)", components: [{ key: "gst", name: "GST", ratePercent: 5 }, { key: "qst", name: "QST", ratePercent: 9.975 }] },
      { key: "gst_pst_bc", name: "GST + PST (BC)", components: [{ key: "gst", name: "GST", ratePercent: 5 }, { key: "pst_bc", name: "PST", ratePercent: 7 }] },
      one("zero", "Zero-rated", 0),
    ],
  },
  US: {
    country: "US", currency: "USD", fiscalYearStartMonth: 1, pricesIncludeTax: false,
    // sales tax is set per state/locality by the user; we seed a placeholder they edit
    taxRates: [one("sales_tax", "Sales tax", 0)],
  },
  GB: {
    country: "GB", currency: "GBP", fiscalYearStartMonth: 4, pricesIncludeTax: true,
    taxRates: [one("vat20", "VAT 20%", 20), one("vat5", "VAT 5%", 5), one("zero", "Zero-rated", 0)],
  },
  AU: {
    country: "AU", currency: "AUD", fiscalYearStartMonth: 7, pricesIncludeTax: true,
    taxRates: [one("gst", "GST 10%", 10), one("free", "GST-free", 0)],
  },
  XX: {
    country: "XX", currency: "USD", fiscalYearStartMonth: 1, pricesIncludeTax: false,
    taxRates: [one("tax", "Tax-free", 0)], // not "No tax": that is already the empty choice in every tax dropdown
  },
};

export function countryPack(country: string): CountryPack {
  return COUNTRY_PACKS[country.toUpperCase()] ?? COUNTRY_PACKS.XX!;
}

/** Archiving keeps history (archived accounts just take no new lines); only system accounts are protected. */
export function canArchiveAccount(code: string): { ok: boolean; reason?: string } {
  if ((Object.values(SYSTEM_ACCOUNTS) as string[]).includes(code)) return { ok: false, reason: "This account is used automatically and can't be archived" };
  return { ok: true };
}
