/**
 * The integrations catalogue: what each connector brings in and sends out, in plain words (no internal
 * vocabulary on user surfaces). Pure data + search; safe for client components.
 */

export type Category = "accounting" | "email_calendar" | "payments" | "messaging" | "marketing" | "data_files" | "developers";
export type Availability = "available" | "beta" | "coming_soon" | "built_in";
export type AuthKind = "api_key" | "basic" | "oauth2" | "webhook_secret" | "none" | "bot_token";

export const CATEGORIES: { id: Category; label: string }[] = [
  { id: "accounting", label: "Accounting" },
  { id: "email_calendar", label: "Email & calendar" },
  { id: "payments", label: "Payments" },
  { id: "messaging", label: "Messaging" },
  { id: "marketing", label: "Marketing" },
  { id: "data_files", label: "Data & files" },
  { id: "developers", label: "Developers" },
];

export interface CatalogueEntry {
  id: string;
  name: string;
  category: Category;
  /** One short line for the card. */
  tagline: string;
  /** What arrives in One. */
  bringsIn: string[];
  /** What One sends there (empty = import only). */
  sendsOut: string[];
  /** Which One apps the data lands in (shown as small labels). */
  apps: ("CRM" | "Operations" | "Marketing" | "Chat")[];
  auth: AuthKind;
  /** OAuth connectors: also accept the workspace's own app credentials (works without our app registration). */
  ownAppCredentials?: boolean;
  availability: Availability;
  /** Release group: 1 = this release. */
  tier: 1 | 2 | 3;
  /** Words people search for besides the name. */
  keywords: string[];
  /** Polite default request budget per minute for one connection. */
  ratePerMinute?: number;
  /** Where admins create keys or apps (provider's own docs). */
  setupUrl?: string;
  /** Short connect-screen help, plain words. */
  connectHelp?: string;
  /**
   * Provider logo (path under the app's public assets). Unset for every entry until the maintainer approves logo use per
   * provider under that provider's brand rules; the card then shows our own category icon in the same 40x40 slot.
   */
  logo?: string;
}

export const CATALOGUE: CatalogueEntry[] = [
  // ── Data & files / developers (T1) ──
  { id: "spreadsheet", name: "CSV and Excel", category: "data_files", tagline: "Bring in any list from a spreadsheet, or download your records.", bringsIn: ["Contacts, companies and deals", "Customers, products and invoices", "Email audiences"], sendsOut: ["A spreadsheet of any list you can see"], apps: ["CRM", "Operations", "Marketing"], auth: "none", availability: "available", tier: 1, keywords: ["csv", "xlsx", "excel", "spreadsheet", "import", "export", "upload", "google sheets", "numbers"], connectHelp: "Upload a .csv or .xlsx file up to 4 MB. You choose which column goes where before anything is saved." },
  { id: "webhooks", name: "Webhooks", category: "developers", tagline: "Send events to any URL, or receive data from your own tools.", bringsIn: ["Records sent from your other tools"], sendsOut: ["Events such as deal won or invoice paid, signed so you can verify them"], apps: ["CRM", "Operations", "Marketing", "Chat"], auth: "webhook_secret", availability: "available", tier: 1, keywords: ["webhook", "http", "api", "post", "callback", "events"], connectHelp: "Add the address that should receive events and pick which events to send. We sign every request." },
  { id: "zapier", name: "Zapier and Make", category: "developers", tagline: "Connect thousands of apps through Zapier or Make.", bringsIn: ["Anything a Zap or scenario sends to One"], sendsOut: ["Events in One can start a Zap"], apps: ["CRM", "Operations", "Marketing", "Chat"], auth: "webhook_secret", availability: "available", tier: 1, keywords: ["zapier", "make", "integromat", "n8n", "automation", "no code"], connectHelp: "Use 'Webhooks by Zapier' (or Make's HTTP module) with the addresses shown here." },
  // ── Email & calendar ──
  { id: "google", name: "Google Workspace", category: "email_calendar", tagline: "Contacts, meetings and emails from Google, on the right person in CRM.", bringsIn: ["Contacts", "Calendar meetings with your contacts", "Emails with your contacts (subject, people and time)"], sendsOut: [], apps: ["CRM"], auth: "oauth2", ownAppCredentials: true, availability: "beta", tier: 1, keywords: ["gmail", "google calendar", "google contacts", "g suite", "workspace", "email", "calendar"], ratePerMinute: 600, setupUrl: "https://console.cloud.google.com/apis/credentials", connectHelp: "Sign in with Google and allow One to read your contacts, calendar and email details (subject, people and time; never what the email says). Meetings and emails show only on people already in CRM. You can disconnect at any time." },
  { id: "microsoft365", name: "Microsoft 365", category: "email_calendar", tagline: "Outlook mail, calendar and contacts.", bringsIn: ["Contacts", "Calendar events", "Email conversations with your contacts"], sendsOut: [], apps: ["CRM"], auth: "oauth2", ownAppCredentials: true, availability: "coming_soon", tier: 2, keywords: ["outlook", "office 365", "exchange", "microsoft", "email", "calendar"] },
  { id: "calendly", name: "Calendly", category: "email_calendar", tagline: "Booked meetings appear on the right contact.", bringsIn: ["Booked meetings", "New contacts from bookings"], sendsOut: [], apps: ["CRM"], auth: "oauth2", availability: "coming_soon", tier: 2, keywords: ["calendly", "booking", "scheduling", "meetings"] },
  // ── Payments ──
  { id: "stripe", name: "Stripe", category: "payments", tagline: "Customers, invoices, payments and products from Stripe.", bringsIn: ["Customers", "Invoices", "Payments", "Products"], sendsOut: [], apps: ["Operations", "CRM"], auth: "api_key", availability: "beta", tier: 1, keywords: ["stripe", "payments", "cards", "billing", "subscriptions", "checkout"], ratePerMinute: 1500, setupUrl: "https://dashboard.stripe.com/apikeys", connectHelp: "Paste a restricted key from your Stripe dashboard with read access." },
  { id: "shopify", name: "Shopify", category: "payments", tagline: "Orders, customers and products from your store.", bringsIn: ["Orders", "Customers", "Products and stock"], sendsOut: [], apps: ["Operations", "CRM", "Marketing"], auth: "oauth2", availability: "coming_soon", tier: 2, keywords: ["shopify", "store", "ecommerce", "orders"] },
  // ── Accounting ──
  { id: "quickbooks", name: "QuickBooks Online", category: "accounting", tagline: "Keep customers, invoices and your chart of accounts in step.", bringsIn: ["Customers and vendors", "Chart of accounts", "Products and services", "Invoices, bills and payments"], sendsOut: [], apps: ["Operations"], auth: "oauth2", ownAppCredentials: true, availability: "beta", tier: 1, keywords: ["quickbooks", "intuit", "qbo", "accounting", "bookkeeping", "invoices"], ratePerMinute: 450, setupUrl: "https://developer.intuit.com/app/developer/dashboard", connectHelp: "Sign in to QuickBooks and pick the company to connect." },
  { id: "xero", name: "Xero", category: "accounting", tagline: "Contacts, invoices, bills and payments from Xero.", bringsIn: ["Contacts", "Chart of accounts", "Products and services (items)", "Invoices, bills and payments"], sendsOut: [], apps: ["Operations"], auth: "oauth2", ownAppCredentials: true, availability: "beta", tier: 1, keywords: ["xero", "accounting", "bookkeeping", "invoices"], ratePerMinute: 55, setupUrl: "https://developer.xero.com/app/manage", connectHelp: "Sign in to Xero and choose the organisation to connect." },
  { id: "wave", name: "Wave", category: "accounting", tagline: "Customers, products and invoices from Wave.", bringsIn: ["Customers", "Products and services", "Invoices", "Chart of accounts", "Sales taxes"], sendsOut: [], apps: ["Operations"], auth: "oauth2", ownAppCredentials: true, availability: "beta", tier: 1, keywords: ["wave", "waveapps", "accounting", "invoices"], ratePerMinute: 60, setupUrl: "https://developer.waveapps.com/hc/en-us/articles/360019762711", connectHelp: "Sign in to Wave and choose the business to connect." },
  // ── Messaging ──
  { id: "twilio", name: "Twilio", category: "messaging", tagline: "Send and receive text messages from your own number.", bringsIn: ["Text message history", "Call log"], sendsOut: ["Text messages from your apps and automations"], apps: ["CRM", "Chat"], auth: "basic", availability: "beta", tier: 1, keywords: ["twilio", "sms", "text", "phone", "calls", "voice"], ratePerMinute: 600, setupUrl: "https://console.twilio.com/", connectHelp: "Paste your Account SID and Auth Token from the Twilio console, then choose the number to send from." },
  { id: "telegram", name: "Telegram", category: "messaging", tagline: "Message customers from your own Telegram bot.", bringsIn: ["Replies to your bot"], sendsOut: ["Messages from your apps and automations"], apps: ["CRM", "Chat"], auth: "bot_token", availability: "available", tier: 1, keywords: ["telegram", "bot", "chat"], connectHelp: "Paste the token @BotFather gave you for your bot." },
  { id: "email_sending", name: "Email sending", category: "messaging", tagline: "Emails from your apps are sent for you.", bringsIn: ["Replies to emails you send"], sendsOut: ["Emails from sequences, invoices and campaigns"], apps: ["CRM", "Operations", "Marketing"], auth: "none", availability: "built_in", tier: 1, keywords: ["email", "smtp", "resend", "send"] },
  { id: "slack", name: "Slack", category: "messaging", tagline: "Bring Slack conversations into Chat, or post updates to Slack.", bringsIn: ["Channels and messages"], sendsOut: ["Notifications to a Slack channel"], apps: ["Chat"], auth: "oauth2", availability: "coming_soon", tier: 2, keywords: ["slack", "chat", "channels"] },
  // ── Marketing ──
  { id: "hubspot", name: "HubSpot", category: "marketing", tagline: "Move contacts, companies and deals over from HubSpot.", bringsIn: ["Contacts", "Companies", "Deals"], sendsOut: [], apps: ["CRM"], auth: "oauth2", availability: "coming_soon", tier: 2, keywords: ["hubspot", "crm", "import", "migrate"] },
  { id: "salesforce", name: "Salesforce", category: "marketing", tagline: "Move accounts, contacts and opportunities over from Salesforce.", bringsIn: ["Accounts", "Contacts", "Opportunities"], sendsOut: [], apps: ["CRM"], auth: "oauth2", availability: "coming_soon", tier: 2, keywords: ["salesforce", "sfdc", "crm", "import", "migrate"] },
  { id: "pipedrive", name: "Pipedrive", category: "marketing", tagline: "Move people, organisations and deals over from Pipedrive.", bringsIn: ["People", "Organisations", "Deals"], sendsOut: [], apps: ["CRM"], auth: "api_key", availability: "coming_soon", tier: 2, keywords: ["pipedrive", "crm", "import", "migrate"] },
  { id: "mailchimp", name: "Mailchimp", category: "marketing", tagline: "Bring your audiences over, with their consent status.", bringsIn: ["Audience members and tags"], sendsOut: [], apps: ["Marketing"], auth: "oauth2", availability: "coming_soon", tier: 2, keywords: ["mailchimp", "newsletter", "audience", "email marketing"] },
  { id: "google_analytics", name: "Google Analytics", category: "marketing", tagline: "Website visits and conversions next to your campaigns.", bringsIn: ["Daily visits, sources and conversions"], sendsOut: [], apps: ["Marketing"], auth: "oauth2", availability: "coming_soon", tier: 2, keywords: ["ga4", "google analytics", "traffic", "website"] },
  { id: "search_console", name: "Google Search Console", category: "marketing", tagline: "Search queries and rankings for your site.", bringsIn: ["Queries, clicks and positions"], sendsOut: [], apps: ["Marketing"], auth: "oauth2", availability: "coming_soon", tier: 2, keywords: ["search console", "seo", "google search"] },
  { id: "google_ads", name: "Google Ads", category: "marketing", tagline: "Ad spend and results by campaign.", bringsIn: ["Campaign spend, clicks and conversions"], sendsOut: [], apps: ["Marketing"], auth: "oauth2", availability: "coming_soon", tier: 2, keywords: ["google ads", "adwords", "ppc", "ads"] },
  { id: "plausible", name: "Plausible", category: "marketing", tagline: "Privacy-friendly website stats.", bringsIn: ["Daily visits and sources"], sendsOut: [], apps: ["Marketing"], auth: "api_key", availability: "coming_soon", tier: 3, keywords: ["plausible", "analytics", "traffic"] },
  { id: "social", name: "X, Instagram and Reddit", category: "marketing", tagline: "Schedule posts from your content calendar.", bringsIn: [], sendsOut: ["Scheduled posts"], apps: ["Marketing"], auth: "oauth2", availability: "coming_soon", tier: 3, keywords: ["twitter", "x", "instagram", "reddit", "social", "posting"] },
  // ── Data sources ──
  { id: "postgres", name: "Postgres database", category: "data_files", tagline: "Read rows from your own database into One (read-only).", bringsIn: ["Rows from tables you choose"], sendsOut: [], apps: ["CRM", "Operations", "Marketing"], auth: "basic", availability: "coming_soon", tier: 2, keywords: ["postgres", "postgresql", "supabase", "database", "sql"] },
  { id: "vercel", name: "Vercel", category: "developers", tagline: "Form submissions and deploy updates from your websites.", bringsIn: ["Form submissions", "Deploy status"], sendsOut: [], apps: ["Marketing"], auth: "api_key", availability: "coming_soon", tier: 2, keywords: ["vercel", "website", "forms", "deploys"] },
  { id: "github", name: "GitHub", category: "developers", tagline: "Issues and pull requests next to your projects.", bringsIn: ["Issues", "Pull requests"], sendsOut: [], apps: ["Chat"], auth: "oauth2", availability: "coming_soon", tier: 3, keywords: ["github", "git", "issues", "code"] },
];

const fold = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Search by name, keywords, category and data types; every word must match somewhere. Available first. */
export function searchCatalogue(q: string, category: Category | null = null, entries: CatalogueEntry[] = CATALOGUE): CatalogueEntry[] {
  const words = fold(q).split(/\s+/).filter(Boolean);
  const order: Record<Availability, number> = { available: 0, built_in: 1, beta: 0, coming_soon: 2 };
  return entries
    .filter((e) => !category || e.category === category)
    .filter((e) => {
      if (words.length === 0) return true;
      const hay = fold([e.name, e.tagline, e.keywords.join(" "), e.bringsIn.join(" "), e.sendsOut.join(" "), CATEGORIES.find((c) => c.id === e.category)?.label ?? ""].join(" "));
      return words.every((w) => hay.includes(w));
    })
    .sort((a, b) => order[a.availability] - order[b.availability] || a.tier - b.tier || a.name.localeCompare(b.name));
}

export function catalogueEntry(id: string): CatalogueEntry | undefined {
  return CATALOGUE.find((e) => e.id === id);
}
