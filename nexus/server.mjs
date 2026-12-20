import { homedir } from "node:os";
import { createServer } from "node:http";
import { appendFile, readFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
const dir = resolve(
    process.env.DATA_DIR || resolve(homedir(), ".nexus-requests"),
  ),
  limits = new Map();
const routes = [
  "",
  "product",
  "solutions",
  "showcase",
  "showcase/engine",
  "showcase/drive",
  "showcase/turbine",
  "demo",
  "access",
  "pricing",
  "about",
  "guide",
  "contact",
  "privacy",
  "terms",
];
if (dir === resolve("dist") || dir.startsWith(resolve("dist") + "/"))
  throw Error("Store data outside dist");
await mkdir(dir, { recursive: true, mode: 0o700 });
const template = await readFile("dist/index.html", "utf8");
setInterval(() => {
  for (const [k, v] of limits) if (Date.now() > v.until) limits.delete(k);
}, 60000).unref();
createServer(async (req, res) => {
  const reply = (status, content, type = "application/json") => {
    res.writeHead(status, {
      "content-type": type,
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(content);
  };
  try {
    const path = new URL(req.url, "http://localhost").pathname.replace(
      /^\/|\/$/g,
      "",
    );
    const origin = process.env.SITE_URL || "http://localhost:4173";
    if (path === "api/requests") {
      if (
        req.method !== "POST" ||
        req.headers["content-type"] !== "application/json" ||
        req.headers["sec-fetch-site"] === "cross-site"
      )
        return reply(403, "{}");
      const ip = req.socket.remoteAddress,
        now = Date.now(),
        limit = limits.get(ip) || { n: 0, until: now + 60000 };
      limits.set(ip, limit);
      if (++limit.n > 10) return reply(429, "{}");
      let raw = "";
      req.setEncoding("utf8");
      for await (const c of req) {
        raw += c;
        if (raw.length > 8000) return reply(413, "{}");
      }
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return reply(400, "{}");
      }
      if (
        data?.consent !== "on" ||
        typeof data.contact !== "boolean" ||
        !/^\S+@[^@\s]+\.[^@\s]+$/.test(data.Email)
      )
        return reply(422, "{}");
      const entry = {
        time: new Date().toISOString(),
        contact: data.contact,
        consent: true,
      };
      for (const k of [
        "Name",
        "Email",
        ...(data.contact
          ? ["Message"]
          : ["Professional role", "Design interest", "Company (optional)"]),
      ]) {
        const v = data[k] ?? "";
        if (
          typeof v !== "string" ||
          (!v.trim() && !k.startsWith("Company")) ||
          v.length > (k === "Message" ? 1500 : 150)
        )
          return reply(422, "{}");
        entry[k] = v.trim();
      }
      await appendFile(
        resolve(dir, "requests.jsonl"),
        JSON.stringify(entry) + "\n",
        { mode: 0o600 },
      );
      return reply(201, '{"accepted":true}');
    }
    if (!["GET", "HEAD"].includes(req.method)) return reply(405, "{}");
    if (/^[a-z-]+\.webp$/.test(path))
      return reply(200, await readFile("dist/" + path), "image/webp");
    if (path === "robots.txt")
      return reply(
        200,
        `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml`,
        "text/plain",
      );
    if (path === "sitemap.xml")
      return reply(
        200,
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${routes.map((r) => `<url><loc>${origin}/${r}</loc></url>`).join("")}</urlset>`,
        "application/xml",
      );
    const valid = routes.includes(path),
      name =
        valid && path
          ? path
              .split("/")
              .pop()
              .replace(/^./, (s) => s.toUpperCase())
          : "";
    const html = template
      .replace(
        "</head>",
        valid
          ? `<link rel="canonical" href="${origin}/${path}"/></head>`
          : '<meta name="robots" content="noindex"/></head>',
      )
      .replace('content="/engine.webp"', `content="${origin}/engine.webp"`);
    reply(
      valid ? 200 : 404,
      name
        ? html
            .replace(/<title>.*?<\/title>/, `<title>${name} — NEXUS ∞</title>`)
            .replace("Discover NEXUS through", `${name} at NEXUS — discover`)
        : html,
      "text/html; charset=utf-8",
    );
  } catch (e) {
    reply(e.code === "ENOENT" ? 404 : 500, "{}");
  }
}).listen(Number(process.env.PORT || 4173));
