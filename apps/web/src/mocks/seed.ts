/**
 * Deterministic seeded fixtures (brief §11). Same seed → same catalog on
 * every machine. Content QA lives in seed.test.ts (no duplicates, length
 * limits, required fields) — the build fails on placeholder-grade content.
 */
import type {
  AgentDetail,
  AuditEvent,
  ChartKind,
  Invoice,
  LedgerEntry,
  Me,
  NotificationItem,
  PaymentMethod,
  Publisher,
  RankedAgent,
  Review,
  RunSummary,
  Story,
  Team,
  Tool,
} from "@/lib/api/contract";

/* ---------------- PRNG ---------------- */

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;
const pick = <T,>(rng: Rng, arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)] as T;
const pickN = <T,>(rng: Rng, arr: readonly T[], n: number): T[] => {
  const copy = [...arr];
  const out: T[] = [];
  while (out.length < n && copy.length) {
    const i = Math.floor(rng() * copy.length);
    out.push(copy.splice(i, 1)[0] as T);
  }
  return out;
};
const int = (rng: Rng, min: number, max: number) =>
  min + Math.floor(rng() * (max - min + 1));

export const SEED = 20261208;
export const NOW = "2026-12-08T09:00:00.000Z";
const daysAgo = (rng: Rng, maxDays: number) => {
  const d = new Date(NOW);
  d.setUTCDate(d.getUTCDate() - int(rng, 0, maxDays));
  return d.toISOString();
};
const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

/* ---------------- Content pools ---------------- */

const CATEGORIES = [
  "Email & Inbox",
  "Calendar & Scheduling",
  "Research",
  "Writing",
  "Sales & Outreach",
  "Support",
  "Documents",
  "Finance",
  "Browser & Web",
  "Code",
  "Data",
  "Meetings",
] as const;

const FIRST =
  "Atlas Beacon Compass Harbor Juniper Keel Lantern Meridian Northstar Orbit Pilot Quill Relay Signal Tempo Umbra Vector Waypoint Zenith Fern Copper".split(
    " ",
  );
const SECOND =
  "Research Inbox Desk Brief Ledger Notes Calendar Draft Support Followup Scout Compiler".split(
    " ",
  );

type Category = (typeof CATEGORIES)[number];

const TAGLINES: Record<Category, string[]> = {
  "Email & Inbox": [
    "Drafts replies for your review, files the rest",
    "Triages your inbox before your first coffee",
    "Writes in your voice, sends only when you say so",
  ],
  "Calendar & Scheduling": [
    "Finds the slot, sends the invite, guards your focus time",
    "Reschedules the cascade without the email chain",
  ],
  Research: [
    "Reads fifty sources so you read one brief",
    "Turns questions into sourced, cited summaries",
  ],
  Writing: [
    "Drafts in your style, cites every claim",
    "From bullet points to a clean first draft",
  ],
  "Sales & Outreach": [
    "Researches prospects, drafts warm outreach",
    "Keeps your pipeline current while you sell",
  ],
  Support: [
    "Answers routine tickets, escalates the rest with context",
    "Drafts support replies your team approves in one click",
  ],
  Documents: [
    "Turns messy files into tidy, searchable documents",
    "Redlines, summarizes, and files — with your rules",
  ],
  Finance: [
    "Reconciles expenses and flags what looks off",
    "Chases invoices politely, on schedule",
  ],
  "Browser & Web": [
    "Browses, compares, and reports back in minutes",
    "Watches prices and pages so you do not have to",
  ],
  Code: [
    "Reviews pull requests and drafts the fixes",
    "Triages issues, labels, and first responses",
  ],
  Data: [
    "Cleans the sheet, charts the story, writes the summary",
    "Joins your tables and answers in plain words",
  ],
  Meetings: [
    "Preps the brief, captures decisions, sends the recap",
    "Turns recordings into actions with owners",
  ],
};

const OPENERS: Record<Category, string[]> = {
  "Email & Inbox": [
    "Most inboxes fail on volume, not on effort. This agent reads every message first, groups it by what it needs, and drafts the replies a busy person would have written an hour later.",
    "It starts where the day starts: the inbox. Every thread is read, sorted, and given a draft or a next step before you open it.",
  ],
  "Calendar & Scheduling": [
    "Scheduling eats the week in small bites. This agent handles the negotiation — proposing times, checking conflicts, sending the invite — and shows you the result before anything is booked.",
    "It treats your calendar as the scarce resource it is, defending focus blocks while quietly arranging everything else around them.",
  ],
  Research: [
    "Good decisions start with reading, and reading is the bottleneck. This agent does the gathering: dozens of sources in, one clear, cited brief out, with the disagreements left visible.",
    "Ask a question the way you would ask a careful colleague. You get a sourced answer, the key evidence quoted, and the open questions listed honestly.",
  ],
  Writing: [
    "Blank pages are expensive. This agent turns your rough notes into a structured draft in your voice, then tightens it line by line while you watch.",
  ],
  "Sales & Outreach": [
    "Outreach fails when it is generic. This agent researches each prospect first — their company, their recent moves, your shared context — then drafts a note that sounds like it took an hour.",
  ],
  Support: [
    "Most tickets are variations on twenty questions. This agent answers the routine ones from your help centre, drafts the rest for your team, and never improvises policy.",
  ],
  Documents: [
    "Documents arrive as chaos and leave as order. This agent extracts, renames, summarises, and files — following rules you set once and can change any time.",
  ],
  Finance: [
    "Money work is mostly checking. This agent reconciles, categorises, and chases, surfacing the exceptions for a human decision instead of burying them.",
  ],
  "Browser & Web": [
    "The web is a library with no catalogue. This agent browses on your behalf — comparing, extracting, monitoring — and brings back evidence, not vibes.",
  ],
  Code: [
    "Review queues grow faster than reviewers. This agent reads the diff first, checks it against your project conventions, and drafts review comments you can approve or edit.",
  ],
  Data: [
    "Spreadsheets answer questions badly and slowly. This agent cleans the table, checks the joins, and returns the number with its workings shown.",
  ],
  Meetings: [
    "Meetings without notes are just expensive conversation. This agent prepares the brief beforehand and turns the discussion into decisions with owners afterwards.",
  ],
};

const CAPABILITIES: Record<Category, string[]> = {
  "Email & Inbox": ["Reads and threads incoming mail", "Drafts replies in your voice", "Flags urgent messages with a one-line summary", "Files newsletters and receipts automatically", "Finds attachments across threads"],
  "Calendar & Scheduling": ["Proposes meeting times across calendars", "Sends invites with agendas attached", "Protects focus blocks you mark", "Reschedules around conflicts", "Prepares a daily brief of your day"],
  Research: ["Searches and reads many sources", "Cites claims it makes", "Compares prices or products side by side", "Tracks a topic and reports changes", "Summarises long documents with quotes"],
  Writing: ["Drafts articles and posts from notes", "Rewrites for tone and length", "Checks facts against sources you trust", "Edits for clarity without flattening voice", "Formats for publishing pipelines"],
  "Sales & Outreach": ["Researches companies and people", "Drafts personalised outreach", "Updates CRM records from conversations", "Scores leads against your criteria", "Prepares call briefs with recent news"],
  Support: ["Answers routine tickets from your help centre", "Drafts replies for agent approval", "Tags and routes tickets by topic", "Summarises long threads for handoff", "Reports recurring issues weekly"],
  Documents: ["Extracts text and tables from PDFs", "Renames and files by your rules", "Summarises long documents", "Compares versions and highlights changes", "Redacts sensitive fields you specify"],
  Finance: ["Categorises expenses against your chart", "Matches invoices to payments", "Drafts polite payment reminders", "Flags duplicates and anomalies", "Builds month-end summaries"],
  "Browser & Web": ["Visits pages and extracts structured data", "Compares products and prices", "Monitors pages for changes", "Fills repeatable web forms for review", "Captures evidence screenshots with sources"],
  Code: ["Reviews diffs against project conventions", "Drafts fix suggestions with tests", "Triages and labels new issues", "Summarises long threads for maintainers", "Checks dependency updates for risk"],
  Data: ["Cleans and deduplicates tables", "Joins datasets and checks row counts", "Charts trends with the workings shown", "Answers questions in plain language", "Exports tidy files for your tools"],
  Meetings: ["Prepares agendas from prior notes", "Captures decisions and owners", "Turns recordings into action lists", "Sends recaps within the hour", "Tracks open items across meetings"],
};

const TRUST_LINES = [
  "Every action is logged, and anything irreversible asks first.",
  "It works inside the permissions you grant, and stops at their edge.",
  "You see sources and workings, not just conclusions.",
  "Nothing is sent, spent, or deleted without your settings allowing it.",
];

const LIMITATIONS = [
  "Works best with clear, written instructions.",
  "Asks before anything irreversible.",
  "May miss context that lives outside your connected tools.",
];

const PUBLISHERS: Array<Pick<Publisher, "slug" | "name" | "verified" | "bio">> = [
  { slug: "northloop-labs", name: "Northloop Labs", verified: true, bio: "A small studio in Pune building careful automation for busy teams. Every release is reviewed by a person before it ships." },
  { slug: "paperplane-studio", name: "Paperplane Studio", verified: true, bio: "Independent software studio. We publish tools we use ourselves, daily." },
  { slug: "kindred-apps", name: "Kindred Apps", verified: true, bio: "Builds inbox and calendar agents for people who hate busywork more than we do." },
  { slug: "fieldnotes-co", name: "Fieldnotes Co", verified: false, bio: "Research tools from a two-person team in Bristol." },
  { slug: "brightline-systems", name: "Brightline Systems", verified: true, bio: "Document and data automation for operations teams." },
  { slug: "studio-marigold", name: "Studio Marigold", verified: true, bio: "Writing tools with an editorial conscience." },
  { slug: "secondbase", name: "Secondbase", verified: false, bio: "Sales automation, honestly labelled." },
  { slug: "quietworks", name: "Quietworks", verified: true, bio: "Support tooling that respects your customers and your team." },
  { slug: "fernway", name: "Fernway", verified: true, bio: "Finance operations for small businesses." },
  { slug: "lowland-labs", name: "Lowland Labs", verified: false, bio: "Browser agents for price and availability tracking." },
  { slug: "copperline", name: "Copperline", verified: true, bio: "Developer tools from maintainers, for maintainers." },
  { slug: "postmark-team", name: "Postmark", verified: true, bio: "Mail infrastructure people. Now mail agents too." },
  { slug: "aperture-nine", name: "Aperture Nine", verified: false, bio: "Data cleaning and reporting, built in the open." },
  { slug: "slowrise", name: "Slowrise", verified: true, bio: "Meeting tools that make fewer, better meetings." },
  { slug: "truebound", name: "Truebound", verified: true, bio: "Verified data, cited claims, no invented numbers." },
];

const TOOL_DEFS: Array<{ name: string; slug: string; type: Tool["type"]; tagline: string; scopes: string[] }> = [
  { name: "Mailbox", slug: "mailbox", type: "integration", tagline: "Read and draft in your email, with your approval", scopes: ["mail:read", "mail:draft"] },
  { name: "Calendar", slug: "calendar", type: "integration", tagline: "See your schedule and book time with others", scopes: ["calendar:read", "calendar:write"] },
  { name: "Contacts", slug: "contacts", type: "integration", tagline: "Look up people and keep details current", scopes: ["contacts:read"] },
  { name: "Cloud Drive", slug: "cloud-drive", type: "integration", tagline: "Find, read, and organise your files", scopes: ["files:read", "files:write"] },
  { name: "Chat Workspace", slug: "chat-workspace", type: "integration", tagline: "Read channels and draft messages for review", scopes: ["chat:read", "chat:draft"] },
  { name: "Pipeline CRM", slug: "pipeline-crm", type: "integration", tagline: "Keep deals and contacts up to date", scopes: ["crm:read", "crm:write"] },
  { name: "Support Desk", slug: "support-desk", type: "integration", tagline: "Read tickets and draft replies", scopes: ["tickets:read", "tickets:draft"] },
  { name: "Browser", slug: "browser", type: "browser", tagline: "Visit public pages and extract what matters", scopes: ["web:browse"] },
  { name: "Web Search", slug: "web-search", type: "integration", tagline: "Search the public web with cited results", scopes: ["web:search"] },
  { name: "Code Repo", slug: "code-repo", type: "integration", tagline: "Read code and propose changes for review", scopes: ["repo:read", "repo:propose"] },
  { name: "Project Tracker", slug: "project-tracker", type: "integration", tagline: "Read tasks and update status you approve", scopes: ["tasks:read", "tasks:write"] },
  { name: "Notes", slug: "notes", type: "integration", tagline: "Keep notes searchable and tidy", scopes: ["notes:read", "notes:write"] },
  { name: "Spreadsheets", slug: "spreadsheets", type: "integration", tagline: "Read and update tables cell by cell", scopes: ["sheets:read", "sheets:write"] },
  { name: "Maps & Places", slug: "maps", type: "skill", tagline: "Look up places, distances, and opening hours", scopes: ["places:read"] },
  { name: "Payments", slug: "payments", type: "connector", tagline: "Accept payments through a PCI-safe hosted flow", scopes: ["payments:charge"] },
  { name: "Video Calls", slug: "video-calls", type: "integration", tagline: "Join calls, transcribe, and summarise", scopes: ["calls:join", "calls:transcribe"] },
  { name: "Knowledge Base", slug: "knowledge-base", type: "knowledge", tagline: "Answer from your own help centre and docs", scopes: ["kb:read"] },
  { name: "Email Marketing", slug: "email-marketing", type: "connector", tagline: "Draft campaigns for your list, send after review", scopes: ["campaigns:draft", "campaigns:send"] },
  { name: "Website CMS", slug: "website-cms", type: "connector", tagline: "Draft and publish content with approval", scopes: ["cms:read", "cms:write"] },
  { name: "Accounting", slug: "accounting", type: "connector", tagline: "Reconcile accounts and categorise transactions", scopes: ["accounts:read", "accounts:write"] },
  { name: "HR Records", slug: "hr-records", type: "connector", tagline: "Look up policies and people records, scoped tightly", scopes: ["hr:read"] },
  { name: "Shipping", slug: "shipping", type: "connector", tagline: "Get quotes and print labels after approval", scopes: ["shipping:quote"] },
  { name: "Social Scheduler", slug: "social-scheduler", type: "connector", tagline: "Queue posts across your accounts for review", scopes: ["social:draft"] },
  { name: "News Feed", slug: "news-feed", type: "knowledge", tagline: "Track topics and brief you on changes", scopes: ["news:read"] },
  { name: "Weather", slug: "weather", type: "skill", tagline: "Forecasts for planning and logistics", scopes: ["weather:read"] },
  { name: "Translator", slug: "translator", type: "skill", tagline: "Translate text while keeping tone and terms", scopes: ["translate:text"] },
  { name: "Image Library", slug: "image-library", type: "connector", tagline: "Find and organise licensed images", scopes: ["images:read"] },
  { name: "Video Editor", slug: "video-editor", type: "runtime", tagline: "Trim and caption video in the sandbox", scopes: ["video:edit"] },
  { name: "Data Warehouse", slug: "data-warehouse", type: "connector", tagline: "Query your warehouse with read-only access", scopes: ["warehouse:query"] },
  { name: "Form Builder", slug: "form-builder", type: "connector", tagline: "Create forms and collect responses", scopes: ["forms:write"] },
  { name: "PDF Toolkit", slug: "pdf-toolkit", type: "runtime", tagline: "Extract, merge, and redact PDFs locally", scopes: ["pdf:process"] },
  { name: "OCR Reader", slug: "ocr-reader", type: "runtime", tagline: "Read text from scans and photos", scopes: ["ocr:read"] },
  { name: "Speech to Text", slug: "speech-to-text", type: "runtime", tagline: "Transcribe audio with speaker labels", scopes: ["audio:transcribe"] },
  { name: "Text to Speech", slug: "text-to-speech", type: "runtime", tagline: "Narrate text in natural voices", scopes: ["tts:speak"] },
  { name: "Data Visualiser", slug: "data-visualiser", type: "skill", tagline: "Turn tables into honest charts", scopes: ["charts:build"] },
  { name: "Fact Checker", slug: "fact-checker", type: "skill", tagline: "Verify claims against trusted sources", scopes: ["factcheck:verify"] },
  { name: "Grammar Coach", slug: "grammar-coach", type: "skill", tagline: "Edit for clarity without flattening voice", scopes: ["edit:text"] },
  { name: "Meeting Recorder", slug: "meeting-recorder", type: "browser", tagline: "Record and transcribe browser meetings", scopes: ["meetings:record"] },
  { name: "Price Watcher", slug: "price-watcher", type: "browser", tagline: "Track prices and availability over time", scopes: ["prices:watch"] },
  { name: "RSS Reader", slug: "rss-reader", type: "knowledge", tagline: "Follow feeds and brief you on what changed", scopes: ["rss:read"] },
];

const REVIEWER_NAMES = [
  "Priya Nair", "Marcus Webb", "Ananya Rao", "Tom Ellery", "Sofia Marino", "Dev Patel",
  "Grace Liu", "Omar Haddad", "Ingrid Sørensen", "Rajesh Menon", "Clara Dubois", "Sam Whitaker",
  "Meera Joshi", "Jonas Lindqvist", "Fatima Sheikh", "Oliver Grant", "Nina Petrova", "Karan Malhotra",
  "Elena Rossi", "David Kim", "Aisha Bello", "Peter Novak", "Ritu Sharma", "Lucas Meyer",
  "Hannah Cole", "Vikram Reddy", "Julia Santos", "Adam Nowak", "Leila Mansour", "Chris Dalton",
];

const REVIEW_BODIES: Array<{ title: string; body: string; stars: number }> = [
  { title: "Quietly excellent", body: "It does the boring first pass so well that I only see the interesting parts. Drafts sound like me on a good day. The log makes it easy to trust.", stars: 5 },
  { title: "Good, with one caveat", body: "Accurate and fast on routine work. It stumbled once on an edge case in my data, but flagged its uncertainty instead of guessing — that is the right failure mode.", stars: 4 },
  { title: "Saved my mornings", body: "I used to lose the first hour to triage. Now I open a tidy list with drafts ready. Approvals take two minutes. Worth every credit.", stars: 5 },
  { title: "Careful by design", body: "You can feel the permissions working: it asks before anything outward-facing, and the explanations are plain. Set it up once and think about it never.", stars: 5 },
  { title: "Solid, slightly literal", body: "Follows instructions exactly, which is good until my instructions are vague. Adding one example to the setup fixed most of it.", stars: 4 },
  { title: "The citations sold me", body: "Every claim links to a source I can check. When two sources disagreed, it showed both. That is rare and valuable.", stars: 5 },
  { title: "Promising, still maturing", body: "Version two is noticeably better than one. Edge cases with messy real-world data still need a human glance, but the trajectory is right.", stars: 4 },
  { title: "Does exactly what it says", body: "No surprises, no theatre. It asks before spending, shows its workings, and stops when told. More tools should work this way.", stars: 5 },
  { title: "A relief for a small team", body: "We are four people; this does the work of a patient assistant for the repetitive 80%. The remaining 20% still needs us, as it should.", stars: 5 },
  { title: "Took an afternoon to tune", body: "Setup needs real examples or it guesses at your preferences. Once tuned, it has been right nine times out of ten and honest about the tenth.", stars: 4 },
];

const STORY_BODIES: string[][] = [
  [
    "The best automation is the kind you stop noticing. It handles the first pass — the reading, the sorting, the drafting — and hands you only the moments that actually need a person.",
    "Trust here is not a feeling; it is a mechanism. Every action is scoped to permissions you granted, logged where you can see it, and reversible where reversal matters.",
    "Start small. Connect one tool, watch the log for a week, widen the scope when the behaviour earns it. That order — evidence first, autonomy second — is the whole philosophy.",
  ],
  [
    "Permissions deserve plain sentences. 'Can read your email. Cannot send without asking.' Twelve words that tell you more than a page of legal scope strings.",
    "When an agent asks for something new, it should say what, why, and what happens if you decline. Our review sheet was designed around exactly those three lines.",
  ],
  [
    "A benchmark you cannot inspect is just marketing. Every score in this store links to its suite, its version, and its sample size — because a number without a denominator is an opinion.",
    "Judge an agent the way you would judge a new hire: on evidence from real work, with the workings shown.",
  ],
];

/* ---------------- Generation ---------------- */

export interface SeedData {
  publishers: Publisher[];
  agents: AgentDetail[];
  teams: Team[];
  tools: Tool[];
  stories: Story[];
  reviews: Review[];
  me: Me;
  ledger: LedgerEntry[];
  invoices: Invoice[];
  paymentMethods: PaymentMethod[];
  audit: AuditEvent[];
  notifications: NotificationItem[];
  installedSlugs: string[];
  wishlistSlugs: string[];
  seededRuns: RunSummary[];
  chartDelta: Record<string, number>;
}

function pricingFor(rng: Rng): AgentDetail["pricing"] {
  const roll = rng();
  if (roll < 0.3) return { model: "free", amountMinor: null, currency: null, displayText: "Free", trialRunCount: int(rng, 3, 10) };
  if (roll < 0.55) {
    const amt = int(rng, 3, 45);
    return { model: "per_run", amountMinor: amt, currency: "USD", displayText: `$${(amt / 100).toFixed(2)} per task`, trialRunCount: int(rng, 0, 5), maxCostPerRunMinor: amt * 4 };
  }
  if (roll < 0.8) {
    const amt = int(rng, 800, 2400);
    return { model: "subscription", amountMinor: amt, currency: "USD", displayText: `$${(amt / 100).toFixed(0)} per month`, trialRunCount: int(rng, 5, 10) };
  }
  const amt = int(rng, 1, 12);
  return { model: "usage", amountMinor: amt, currency: "USD", displayText: `From $${(amt / 100).toFixed(2)} per task`, trialRunCount: int(rng, 2, 6) };
}

function permissionsFor(rng: Rng, category: string): AgentDetail["permissions"] {
  const base: AgentDetail["permissions"] = [
    { scope: "workspace:read", resourcePattern: "workspace:*", risk: "low", justification: "Read the workspace structure to do its job.", alwaysRequiresApproval: false },
  ];
  const extra: AgentDetail["permissions"][number][] = [];
  if (category.includes("Email") || category.includes("Support")) {
    extra.push({ scope: "mail:read", resourcePattern: "mail:inbox:*", risk: "low", justification: "Read messages to sort and draft replies.", alwaysRequiresApproval: false });
    extra.push({ scope: "mail:send", resourcePattern: "mail:outbound:*", risk: "high", justification: "Send email on your behalf.", alwaysRequiresApproval: true });
  }
  if (category.includes("Calendar") || category.includes("Meetings")) {
    extra.push({ scope: "calendar:read", resourcePattern: "calendar:primary", risk: "low", justification: "See your schedule to arrange meetings.", alwaysRequiresApproval: false });
    extra.push({ scope: "calendar:write", resourcePattern: "calendar:primary", risk: "medium", justification: "Create and move events you approve.", alwaysRequiresApproval: true });
  }
  if (category.includes("Finance") || category.includes("Sales")) {
    extra.push({ scope: "money:spend", resourcePattern: "payments:*", risk: "high", justification: "Spend within the cap you set.", alwaysRequiresApproval: true });
  }
  if (category.includes("Browser") || category.includes("Research")) {
    extra.push({ scope: "web:browse", resourcePattern: "https://*", risk: "low", justification: "Visit public pages and read them.", alwaysRequiresApproval: false });
  }
  if (category.includes("Code")) {
    extra.push({ scope: "repo:read", resourcePattern: "repo:*", risk: "low", justification: "Read code to review and suggest changes.", alwaysRequiresApproval: false });
    extra.push({ scope: "repo:write", resourcePattern: "repo:*", risk: "high", justification: "Push changes to your repository.", alwaysRequiresApproval: true });
  }
  if (rng() < 0.4) {
    extra.push({ scope: "files:read", resourcePattern: "drive:shared:*", risk: "low", justification: "Read shared files it needs for the task.", alwaysRequiresApproval: false });
  }
  return [...base, ...extra];
}

export function generateSeed(): SeedData {
  const rng = mulberry32(SEED);

  const publishers: Publisher[] = PUBLISHERS.map((p, i) => ({
    id: `pub-${i + 1}`,
    slug: p.slug,
    name: p.name,
    verified: p.verified,
    bio: p.bio,
    websiteUrl: `https://${p.slug}.example.com`,
    agentCount: 0,
    avgRating: null,
    totalRuns: 0,
    trustScore: p.verified ? Math.round((86 + rng() * 12) * 10) / 10 : null,
  }));

  const toolSlugs = TOOL_DEFS.map((t) => t.slug);
  const tools: Tool[] = TOOL_DEFS.map((t, i) => ({
    id: `tool-${i + 1}`,
    slug: t.slug,
    name: t.name,
    type: t.type,
    tagline: t.tagline,
    description: `${t.name} lets agents ${t.tagline.charAt(0).toLowerCase()}${t.tagline.slice(1)}. Connections are scoped, revocable, and logged — the agent only ever sees what you approved.`,
    scopes: t.scopes,
    usedByCount: int(rng, 3, 64),
    connectionState: null,
  }));

  const usedNames = new Set<string>();
  const agents: AgentDetail[] = [];
  const target = 86;
  let guard = 0;
  while (agents.length < target && guard++ < 4000) {
    const name = `${pick(rng, FIRST)} ${pick(rng, SECOND)}`;
    if (usedNames.has(name)) continue;
    usedNames.add(name);
    const category = pick(rng, CATEGORIES);
    const slug = slugify(name);
    const publisher = pick(rng, publishers);
    const pricing = pricingFor(rng);
    const ratingCount = int(rng, 0, 2400);
    const rating = ratingCount < 12 ? null : Math.round((3.6 + rng() * 1.35) * 10) / 10;
    const successSample = ratingCount < 12 ? int(rng, 0, 11) : int(rng, 40, 4000);
    const successRate = successSample < 20 ? null : Math.round((78 + rng() * 21) * 10) / 10;
    const opener = pick(rng, OPENERS[category] ?? OPENERS.Research);
    const caps = pickN(rng, CAPABILITIES[category] ?? CAPABILITIES.Research, 5).map((c) => `${c}.`);
    const padPool = [
      "It will tell you plainly when it cannot do something well, and will show its sources either way.",
      "Setup takes a few minutes: connect the tools you want, set the limits you are comfortable with, and review the first results before widening anything.",
      "If a task is ambiguous, it asks rather than guessing — most people find that one habit is the difference between relief and frustration.",
    ];
    let body = [
      opener,
      `It can: ${caps.slice(0, 3).join(" ")}`,
      `And: ${caps.slice(3).join(" ")}`,
      pick(rng, TRUST_LINES),
    ].join(" ");
    const wc = (s: string) => s.split(/\s+/).filter(Boolean).length;
    let pi = 0;
    while (wc(body) < 84 && pi < padPool.length) {
      body += ` ${padPool[pi++]}`;
    }
    const description = `${body} Built by ${publisher.name}. Works in English${rng() < 0.5 ? " and Hindi" : ""}.`;
    const toolsUsed = pickN(rng, toolSlugs, int(rng, 1, 4));
    agents.push({
      id: `agent-${slug}`,
      slug,
      name,
      tagline: pick(rng, TAGLINES[category] ?? TAGLINES.Research).slice(0, 60),
      avatarSeed: slug,
      publisher: { id: publisher.id, slug: publisher.slug, name: publisher.name, verified: publisher.verified },
      categories: [category, ...(rng() < 0.35 ? [pick(rng, CATEGORIES)] : [])],
      pricing,
      rating,
      ratingCount,
      successRate,
      successSample,
      capabilityTier: pick(rng, ["fast-small", "balanced", "deep-reasoning"] as const),
      autonomyLevel: int(rng, 1, 5),
      avgTaskSeconds: rng() < 0.12 ? null : int(rng, 18, 420),
      costPerTaskMinor: pricing.amountMinor ?? null,
      languages: rng() < 0.45 ? ["en", "hi"] : ["en"],
      contentRating: rng() < 0.08 ? "mature" : rng() < 0.2 ? "teen" : "everyone",
      regions: rng() < 0.85 ? ["worldwide"] : [pick(rng, ["IN", "US", "GB", "DE"] as const)],
      updatedAt: daysAgo(rng, 45),
      version: `1.${int(rng, 0, 9)}.${int(rng, 0, 9)}`,
      waitlist: rng() < 0.06,
      includedWithPlus: rng() < 0.18,
      description,
      canDo: caps.map((c) => c.replace(/\.$/, "")),
      limitations: LIMITATIONS,
      toolsUsed,
      permissions: permissionsFor(rng, category),
      dataHandling: {
        retention: pick(rng, ["none", "30d", "indefinite"] as const),
        thirdPartySharing: rng() < 0.25,
        sharedWith: rng() < 0.25 ? ["Model provider (prompts only)"] : undefined,
        usedForTraining: false,
      },
      defaultApprovalMode: pick(rng, ["ask_every_time", "ask_risky", "autonomous"] as const),
      runsCompleted: int(rng, 0, 90000),
      chartPosition: null,
      versions: [
        { version: "1.0.0", publishedAt: daysAgo(rng, 120), changelog: "First published version.", current: false },
      ],
      evalSuites: [
        { name: "Core tasks", version: "2.1", score: Math.round((80 + rng() * 18) * 10) / 10, date: daysAgo(rng, 30) },
      ],
      runtimeKind: rng() < 0.55 ? "declarative" : "code",
      supportUrl: `https://${publisher.slug}.example.com/support`,
      privacyUrl: `https://${publisher.slug}.example.com/privacy`,
      termsUrl: `https://${publisher.slug}.example.com/terms`,
      statusUrl: `https://${publisher.slug}.example.com/status`,
      sourceUrl: rng() < 0.4 ? `https://example.com/${slug}` : null,
      trialRunsLeft: pricing.trialRunCount && pricing.trialRunCount > 0 ? pricing.trialRunCount : null,
      media: { screenshots: ["conversation", "report", "table"] },
    });
  }

  // versions: give each a current version entry
  for (const a of agents) {
    a.versions = [
      { version: a.version, publishedAt: a.updatedAt, changelog: `Improvements to ${a.categories[0]?.toLowerCase() ?? "core"} handling and clearer summaries.`, current: true },
      { version: "1.0.0", publishedAt: daysAgo(rng, 200), changelog: "First published version.", current: false },
    ].filter((v, i, arr) => arr.findIndex((x) => x.version === v.version) === i);
  }

  // Two agents are suspended by the operator (hidden from catalog lists;
  // their detail pages show the unavailable banner — brief §9.20).
  for (const slug of ["compass-brief", "relay-compiler"]) {
    const target = agents.find((a) => a.slug === slug) ?? agents[3] ?? agents[10];
    if (target) target.suspended = true;
  }

  // publisher aggregates
  for (const p of publishers) {
    const mine = agents.filter((a) => a.publisher.id === p.id);
    p.agentCount = mine.length;
    const rated = mine.filter((a) => a.rating !== null);
    p.avgRating = rated.length
      ? Math.round((rated.reduce((s, a) => s + (a.rating ?? 0), 0) / rated.length) * 10) / 10
      : null;
    p.totalRuns = mine.reduce((s, a) => s + a.runsCompleted, 0);
  }

  // teams
  const teams: Team[] = [];
  const teamNames = [
    "Research Desk", "Launch Crew", "Support Shift", "Inbox Zero", "Diligence Sprint",
    "Content Pipeline", "Market Watch", "Onboarding Relay", "Quarter Close", "Hiring Loop",
    "Release Train", "Customer Pulse", "Proposal Forge", "Safety Net", "Data Room",
    "Briefing Room", "Outreach Squad", "Docs Detail", "Week Ahead", "Incident Response",
    "Board Prep", "Vendor Check", "Reading Group", "Pipeline Hygiene", "Story Desk",
    "Invoice Chase", "Travel Desk", "Handoff Protocol", "Signal & Noise", "Closing Bell",
  ];
  const rolePool = ["Researcher", "Writer", "Fact-checker", "Coordinator", "Analyst", "Reviewer", "Scheduler", "Drafter"];
  for (let i = 0; i < 30; i++) {
    const members = pickN(rng, agents, int(rng, 2, 5));
    teams.push({
      id: `team-${i + 1}`,
      slug: slugify(teamNames[i] ?? `Team ${i + 1}`),
      name: teamNames[i] ?? `Team ${i + 1}`,
      summary: `${members.length} agents chained: each hands off a tidy artefact to the next, with a human checkpoint where it matters.`,
      members: members.map((a, j) => ({ agentSlug: a.slug, role: rolePool[j % rolePool.length] ?? "Member" })),
      edges: members.slice(1).map((a, j) => ({
        from: members[j]?.slug ?? "",
        to: a.slug,
        handoff: `Passes ${rolePool[j]?.toLowerCase() ?? "work"} output`,
      })),
      costPerRunMinor: members.reduce((s, a) => s + (a.costPerTaskMinor ?? 5), 0),
      rating: rng() < 0.2 ? null : Math.round((4 + rng() * 0.9) * 10) / 10,
      ratingCount: int(rng, 10, 900),
      waitlist: rng() < 0.08,
    });
  }

  // stories
  const stories: Story[] = [];
  const storyTitles = [
    "Your mornings, handled quietly", "How to brief an agent well", "Reading the permission sheet",
    "Small teams, quiet automation", "What a good log looks like", "The approval habit",
    "Benchmarks without the hype", "Scheduling without the back-and-forth",
    "Your inbox, triaged by morning", "Citations are a feature",
    "When to let it run on its own", "The two-minute setup",
    "Cost, stated plainly", "A week with an agent assistant",
    "Revoking access should take one tap", "Sample runs to try first",
    "Agents for the rest of us", "Behind the review process",
    "Designing for 'show me the workings'", "The calm stack",
  ];
  for (let i = 0; i < 20; i++) {
    const title = storyTitles[i] ?? `Story ${i + 1}`;
    const long = i < 6;
    const paras = long
      ? [...STORY_BODIES.flat(), ...STORY_BODIES.flat()].slice(0, 9)
      : (STORY_BODIES[i % STORY_BODIES.length] ?? []);
    stories.push({
      id: `story-${i + 1}`,
      slug: slugify(title),
      kind: i === 0 ? "agent_of_the_day" : i % 5 === 3 ? "spotlight" : i % 4 === 2 ? "guide" : "story",
      label: i === 0 ? "Agent of the Day" : i % 5 === 3 ? "Safety Spotlight" : "Story",
      title,
      subtitle: "Notes on agents that earn their keep, from the editors.",
      hue: [25, 70, 120, 175, 220, 265, 310, 350][i % 8] ?? 220,
      body: paras,
      pullQuote: paras?.[1]?.split(".")[0],
      agentSlugs: pickN(rng, agents.map((a) => a.slug), 2),
      publishedAt: daysAgo(rng, 20),
    });
  }

  // reviews (210)
  const reviews: Review[] = [];
  const tagPool = ["Accurate", "Fast", "Easy to set up", "Over-permissive", "Expensive", "Unreliable"];
  for (let i = 0; i < 210; i++) {
    const agent = pick(rng, agents);
    const tpl = pick(rng, REVIEW_BODIES);
    const author = pick(rng, REVIEWER_NAMES);
    reviews.push({
      id: `rev-${i + 1}`,
      agentSlug: agent.slug,
      authorName: author,
      authorInitials: author.split(" ").map((w) => w[0]).slice(0, 2).join(""),
      stars: tpl.stars,
      title: tpl.title,
      body: tpl.body,
      tags: pickN(rng, tagPool, int(rng, 0, 2)),
      verifiedRun: rng() < 0.72,
      helpfulCount: int(rng, 0, 240),
      votedHelpful: false,
      createdAt: daysAgo(rng, 120),
      publisherResponse: rng() < 0.18 ? "Thanks — noted. We tightened the defaults in the latest version; the changelog has the details." : null,
    });
  }

  const me: Me = {
    userId: "user-asha",
    name: "Asha Kapoor",
    email: "asha@example.com",
    plan: "free",
    creditsMinor: 1250,
    countryRegion: "IN",
  };

  const ledger: LedgerEntry[] = [
    { id: "led-1", at: daysAgo(rng, 3), label: "Top-up", amountMinor: 1500, currency: "USD", kind: "purchase" },
    { id: "led-2", at: daysAgo(rng, 2), label: "Run charge", amountMinor: -120, currency: "USD", kind: "capture" },
    { id: "led-3", at: daysAgo(rng, 1), label: "Run charge", amountMinor: -85, currency: "USD", kind: "capture" },
    { id: "led-4", at: daysAgo(rng, 0), label: "Trial credit", amountMinor: 45, currency: "USD", kind: "grant" },
  ];
  const invoices: Invoice[] = [
    { id: "inv-1", date: daysAgo(rng, 30), amountMinor: 1500, currency: "USD", state: "paid" },
    { id: "inv-2", date: daysAgo(rng, 61), amountMinor: 900, currency: "USD", state: "paid" },
  ];
  const paymentMethods: PaymentMethod[] = [
    { id: "pm-1", provider: "card", brand: "Visa", last4: "4242", expMonth: 8, expYear: 2028, isDefault: true },
  ];

  const audit: AuditEvent[] = [
    { id: "aud-1", at: daysAgo(rng, 1), actor: "Asha Kapoor", action: "run.completed", target: "run", detail: "Run finished; cost $0.85" },
    { id: "aud-2", at: daysAgo(rng, 1), actor: "Asha Kapoor", action: "approval.approved", target: "approval", detail: "Approved sending a drafted email" },
    { id: "aud-3", at: daysAgo(rng, 2), actor: "system", action: "grant.created", target: "agent", detail: "Permissions granted scoped to inbox" },
    { id: "aud-4", at: daysAgo(rng, 2), actor: "Asha Kapoor", action: "installation.added", target: "agent", detail: "Added from Discover" },
    { id: "aud-5", at: daysAgo(rng, 3), actor: "system", action: "billing.topup", target: "wallet", detail: "Credits purchased via hosted checkout" },
    { id: "aud-6", at: daysAgo(rng, 4), actor: "Asha Kapoor", action: "connection.revoked", target: "tool", detail: "Revoked a tool connection" },
  ];

  const notifications: NotificationItem[] = [
    { id: "not-1", title: "Approval needed", body: "An agent asked to send an email. It expires in 15 minutes.", at: daysAgo(rng, 0), read: false },
    { id: "not-2", title: "Run completed", body: "Your research run finished. Result is ready to read.", at: daysAgo(rng, 0), read: false },
    { id: "not-3", title: "Update available", body: "An added agent has a new version. Review what changed.", at: daysAgo(rng, 1), read: true },
    { id: "not-4", title: "Credits added", body: "Your top-up landed. Balance is $12.50.", at: daysAgo(rng, 3), read: true },
  ];

  const seededRuns: RunSummary[] = [];
  const runAgents = pickN(rng, agents, 6);
  for (let i = 0; i < 12; i++) {
    const a = runAgents[i % runAgents.length] ?? agents[0]!;
    seededRuns.push({
      id: `run-seed-${i + 1}`,
      agentSlug: a.slug,
      agentName: a.name,
      taskTitle: pick(rng, [
        "Summarise this week's inbox threads",
        "Research competitors and brief me",
        "Prepare tomorrow's meeting pack",
        "Clean the expenses sheet",
        "Draft replies to support tickets",
        "Compare three vendors and recommend",
      ]),
      status: i === 0 ? "waiting_approval" : i === 1 ? "failed" : i === 2 ? "stopped" : "completed",
      startedAt: daysAgo(rng, i),
      durationMs: 42000 + int(rng, 0, 240000),
      costMinor: int(rng, 4, 180),
    });
  }

  const chartDelta: Record<string, number> = {};
  for (const a of agents) chartDelta[a.slug] = int(rng, -9, 12);

  const installedSlugs = (runAgents.slice(0, 2).map((a) => a.slug));
  const wishlistSlugs = pickN(rng, agents.map((a) => a.slug), 5);

  return {
    publishers,
    agents,
    teams,
    tools,
    stories,
    reviews,
    me,
    ledger,
    invoices,
    paymentMethods,
    audit,
    notifications,
    installedSlugs,
    wishlistSlugs,
    seededRuns,
    chartDelta,
  };
}

export function chartRank(data: SeedData, kind: ChartKind): RankedAgent[] {
  const sorted = [...data.agents];
  switch (kind) {
    case "free":
      sorted.sort((a, b) => (a.pricing.model === "free" ? 0 : 1) - (b.pricing.model === "free" ? 0 : 1) || (b.ratingCount - a.ratingCount));
      break;
    case "paid":
      sorted.sort((a, b) => (b.pricing.amountMinor ?? 0) - (a.pricing.amountMinor ?? 0));
      break;
    case "trending":
      sorted.sort((a, b) => (data.chartDelta[b.slug] ?? 0) - (data.chartDelta[a.slug] ?? 0));
      break;
    case "success_rate":
      sorted.sort((a, b) => (b.successRate ?? -1) - (a.successRate ?? -1));
      break;
    case "fastest":
      sorted.sort((a, b) => (a.avgTaskSeconds ?? 9999) - (b.avgTaskSeconds ?? 9999));
      break;
    case "cheapest":
      sorted.sort((a, b) => (a.costPerTaskMinor ?? 99999) - (b.costPerTaskMinor ?? 99999));
      break;
  }
  return sorted.slice(0, 100).map((a, i) => ({
   ...a,
    rank: i + 1,
    rankDelta: data.chartDelta[a.slug] ?? 0,
  }));
}
