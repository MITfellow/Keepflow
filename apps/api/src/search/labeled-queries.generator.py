import json, pathlib

OUT = pathlib.Path(r"C:\Users\DELL\Desktop\AgentStore\apps\api\src\search\labeled-queries.json")

AGENTS = {
    "harbor-calendar": [
        "Harbor Calendar", "harbor calendar", "Harbor", "calendar planner",
        "plan my week", "weekly planner agent", "schedule around deadlines",
        "protect focus time", "buffer time planning", "energy based scheduling",
        "organize my calendar", "find focus blocks", "avoid back to back meetings",
        "week planning assistant", "calendar that respects deadlines",
        "plan around energy and deadlines", "add buffer between meetings",
        "smart calendar agent", "weekly schedule planner", "time blocking help",
    ],
    "meeting-notes": [
        "Meeting Notes", "meeting notes agent", "notes from meetings",
        "record meeting decisions", "action items tracker", "transcript summarizer",
        "who owns what follow up", "meeting decisions and owners",
        "summarize meeting transcripts", "extract action items",
        "meeting recap assistant", "decision log from calls",
        "track follow ups from meetings", "meeting outcomes recorder",
        "turn calls into tasks", "meeting notes that list owners",
        "summarize my meetings", "action owners from meetings",
    ],
    "inbox-triage": [
        "Inbox Triage", "inbox triage agent", "email triage", "sort my inbox",
        "draft email replies", "unread mail summaries", "inbox zero assistant",
        "which emails need answers today", "mail triage drafts replies",
        "summarize unread email", "inbox assistant that never sends",
        "prioritize my email", "draft replies in my voice", "email sorting agent",
        "triage the inbox", "flag urgent messages", "reply drafts for email",
        "manage overload inbox", "mail that needs same day answer",
    ],
    "research-digest": [
        "Research Digest", "research digest agent", "morning research brief",
        "summarize reading list", "cited brief from articles",
        "papers into a digest", "reading list assistant", "compare claims across sources",
        "weekly topic digest", "summarize long articles with citations",
        "research brief generator", "queue articles get brief",
        "digest of papers and posts", "source cited summaries",
        "reading into a brief", "research assistant for reading",
        "summarize what I saved to read", "evidence brief from links",
    ],
    "expense-scout": [
        "Expense Scout", "expense scout agent", "find duplicate charges",
        "duplicate subscriptions finder", "catch double billing",
        "subscription audit", "monthly spend summary",
        "negotiate renewals", "duplicate charge detector",
        "expense tracker for subscriptions", "stop paying twice",
        "find wasted subscriptions", "billing duplicate finder",
        "spend scout", "renewal price increase alerts",
        "cancel request drafts", "audit my subscriptions",
        "where is money leaking subscriptions", "duplicate billing check",
    ],
    "trip-forge": [
        "Trip Forge", "trip forge agent", "plan a trip itinerary",
        "day by day trip plan", "travel budget planner",
        "build itinerary within budget", "trip planner on a budget",
        "compare transport costs for a trip", "travel itinerary builder",
        "plan vacation days and costs", "budget trip itinerary",
        "forge my trip plan", "cheap trip planning assistant",
        "itinerary with cost estimates", "travel plan under budget",
        "day plans for travel", "find affordable routes and stays",
        "trip planning with spending cap", "holiday itinerary maker",
    ],
}

def typos(phrase):
    """Deterministic typo variants: vowel drop, letter swap, doubled letter."""
    out = []
    words = phrase.split()
    for i, w in enumerate(words):
        if len(w) > 4:
            out.append(" ".join(words[:i] + [w[0] + w[2:]] + words[i+1:]))
        if len(w) > 5:
            j = 2
            out.append(" ".join(words[:i] + [w[:j] + w[j+1] + w[j] + w[j+2:]] + words[i+1:]))
        if len(w) > 3:
            out.append(" ".join(words[:i] + [w + w[-1]] + words[i+1:]))
        if len(out) >= 3:
            break
    return out

entries = []
seen = set()
def add(query, relevant):
    key = query.lower()
    if key in seen:
        return
    seen.add(key)
    entries.append({"query": query, "locale": "en", "relevantSlugs": relevant})

for slug, queries in AGENTS.items():
    for q in queries:
        add(q, [slug])
    # 3 typo queries per agent based on its first entries
    typo_src = queries[:2]
    made = 0
    for src in typo_src:
        for t in typos(src):
            if made < 3:
                add(t, [slug])
                made += 1

# Multi-relevant / generic queries
add("productivity", ["harbor-calendar", "inbox-triage", "meeting-notes"])
add("productivity agent", ["harbor-calendar", "inbox-triage", "meeting-notes"])
add("Harbor Labs agents", ["harbor-calendar", "inbox-triage", "meeting-notes"])
add("free agent", ["harbor-calendar", "meeting-notes"])
add("free plan agent", ["harbor-calendar", "meeting-notes"])
add("cheapest agent", ["harbor-calendar", "meeting-notes"])
add("agent that drafts but asks first", ["inbox-triage", "harbor-calendar"])
add("notes and summaries", ["meeting-notes", "research-digest"])
add("summarize documents", ["research-digest", "meeting-notes"])
add("save money on subscriptions", ["expense-scout"])
add("plan travel cheaply", ["trip-forge"])
add("organize my week and inbox", ["harbor-calendar", "inbox-triage"])
add("what should I read this week", ["research-digest"])
add("who is responsible for what after the call", ["meeting-notes"])
add("agent for keeping track of things", ["meeting-notes", "expense-scout", "harbor-calendar"])

# Natural-language questions
add("Can you plan my week around my deadlines?", ["harbor-calendar"])
add("Which of my emails need a reply today?", ["inbox-triage"])
add("Summarize this article with sources", ["research-digest"])
add("Did any service charge me twice?", ["expense-scout"])
add("Turn this meeting transcript into action items", ["meeting-notes"])
add("Build a three day trip under my budget", ["trip-forge"])
add("Help me stop double paying for software", ["expense-scout"])
add("Give me a brief on the papers I saved", ["research-digest"])
add("Draft replies but do not send them", ["inbox-triage"])
add("Protect two hours for deep work each day", ["harbor-calendar"])

# Negative queries (no relevant agent in catalog)
for q in [
    "cryptocurrency trading bot", "video editing filters", "photo enhancement",
    "stock portfolio manager", "recipe finder cooking", "language translator for chat",
    "video game cheat codes", "music playlist maker", "social media scheduler influencer",
    "medical diagnosis assistant", "legal contract drafter", "real estate listings finder",
    "dating profile writer", "crypto wallet tracker", "fitness coach app",
    "homework solver math", "resume builder templates", "podcast editor",
    "smarthome light controller", "flight booking checkout bot",
    "dating advice", "astrology horoscope", "dream interpretation",
    "car repair estimator bot",
]:
    add(q, [])

# Category and publisher queries
for q, rel in [
    ("productivity tools", ["harbor-calendar", "inbox-triage", "meeting-notes"]),
    ("finance agent", ["expense-scout"]),
    ("travel agent", ["trip-forge"]),
    ("research tools", ["research-digest"]),
    ("communication assistant", ["inbox-triage"]),
    ("planning assistant", ["harbor-calendar", "trip-forge"]),
    ("Northwind Systems", ["research-digest", "trip-forge"]),
    ("Acme Intelligence agent", ["expense-scout"]),
    ("Harbor Labs", ["harbor-calendar", "inbox-triage", "meeting-notes"]),
]:
    add(q, rel)

# Long-tail phrasings per agent
EXTRA = {
    "harbor-calendar": [
        "calendar agent for busy founders", "stop meeting overload", "schedule focus Fridays",
        "weekly review planner", "time audit my calendar", "declutter my schedule",
        "defend deep work hours", "smart week ahead", "plan around school runs",
    ],
    "meeting-notes": [
        "call notes into tasks", "decisions from standups", "retro action tracker",
        "client call recap", "meeting follow through", "owners and deadlines list",
        "standup notes summarizer", "missed action items detector",
    ],
    "inbox-triage": [
        "morning inbox briefing", "newsletters versus real mail", "unsubscribe candidates in inbox",
        "draft follow up emails", "inbox triage for support tickets", "zero inbox workflow",
        "reply draft assistant", "important mail surfacing",
    ],
    "research-digest": [
        "arxiv digest", "policy brief from sources", "compare two studies",
        "weekly reading digest", "evidence synthesis", "claim checker summaries",
        "papers to plain english brief", "reading queue clearer",
    ],
    "expense-scout": [
        "unused saas audit", "price hike watcher", "duplicate seat billing",
        "subscription creep amount", "vendor renewal tracker", "wasted seats finder",
        "annual renewals to cancel", "find forgotten trials charging",
    ],
    "trip-forge": [
        "weekend in Kyoto itinerary", "road trip budget planner", "train versus flight costs",
        "family trip day plans", "cheap city break plan", "backpacking route budget",
        "itinerary with map friendly days", "honeymoon budget itinerary",
    ],
}
for slug, qs in EXTRA.items():
    for q in qs:
        add(q, [slug])

OUT.write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")
pos = sum(1 for e in entries if e["relevantSlugs"])
print(f"total={len(entries)} positive={pos} negative={len(entries)-pos}")
