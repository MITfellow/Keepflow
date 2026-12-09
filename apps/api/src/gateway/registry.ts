/**
 * First-party tool registry (M6): 12 generic tools agents can connect
 * to. Names/scopes are platform-level concepts (no third-party brand
 * marks); connection flows for remaining tool types land in M9.
 */
export interface ToolSeed {
  slug: string;
  name: string;
  type: string;
  tagline: string;
  description: string;
  scopes: string[];
}

export const TOOL_SEEDS: ToolSeed[] = [
  { slug: "calendar", name: "Calendar", type: "integration", tagline: "Read and propose calendar events.", description: "Connects your primary calendar so agents can read availability and draft events for approval.", scopes: ["calendar.read", "calendar.write"] },
  { slug: "mail", name: "Mail", type: "integration", tagline: "Read mail and draft replies — sending always asks first.", description: "Connects your inbox. Agents may read and draft; sending is high-risk and always requires approval.", scopes: ["mail.read", "mail.send"] },
  { slug: "files", name: "File store", type: "connector", tagline: "Read and write files in one folder you choose.", description: "A scoped file connection limited to a folder you pick. Reads/writes outside it are denied by policy.", scopes: ["files.read", "files.write"] },
  { slug: "chat", name: "Team chat", type: "integration", tagline: "Post updates to channels you choose.", description: "Connects workspace chat so agents can read channels and post updates after approval.", scopes: ["chat.read", "chat.send"] },
  { slug: "web-search", name: "Web search", type: "connector", tagline: "Search public pages and return cited snippets.", description: "Read-only public web search. Results are untrusted content and injection-scanned.", scopes: ["search.web"] },
  { slug: "browser", name: "Browser", type: "browser", tagline: "Browse public pages inside the sandbox.", description: "Sandboxed browsing of public https pages. Private/local addresses are blocked by the egress guard.", scopes: ["browser.open", "browser.act"] },
  { slug: "notes", name: "Notes", type: "knowledge", tagline: "Read and append to your notes collections.", description: "Connects note collections so agents can retrieve context and append summaries.", scopes: ["notes.read", "notes.write"] },
  { slug: "contacts", name: "Contacts", type: "connector", tagline: "Look up people you work with.", description: "Read-only contact lookup scoped to your address book.", scopes: ["contacts.read"] },
  { slug: "tasks", name: "Tasks", type: "integration", tagline: "Create and update your task lists.", description: "Connects task lists so agents can file follow-ups from meetings and mail.", scopes: ["tasks.read", "tasks.write"] },
  { slug: "spreadsheets", name: "Spreadsheets", type: "connector", tagline: "Read and update shared sheets.", description: "Connects spreadsheet files for reporting agents; writes are policy-checked.", scopes: ["sheets.read", "sheets.write"] },
  { slug: "crm", name: "CRM", type: "integration", tagline: "Look up accounts and log activity.", description: "Connects your CRM so agents can prepare account briefs and log approved activity.", scopes: ["crm.read", "crm.write"] },
  { slug: "code-runner", name: "Code runner", type: "runtime", tagline: "Run code in the sandbox with no ambient credentials.", description: "Executes code only inside the sandbox. No provider keys, database credentials, or network egress by default.", scopes: ["code.run"] },
];
