/**
 * Home shell contract tests: real HTTP servers on ephemeral loopback
 * ports (harness mirrored from journal-settings.test.ts, whose helpers
 * are not exported), temp data/journal trees under the OS temp dir.
 * No network beyond 127.0.0.1, no sleeps, per-test cores.
 *
 * Coordinator note: the ui.ts splice of the home-hero /
 * home-suggestions fragments is in flight, so hero/suggestion markers
 * are asserted tolerantly (OR forms below) to pass both pre-splice
 * (CSS ::after fallback + static home-suggestions block) and
 * post-splice (home-prompt element + dxSetHomePrompt /
 * dx-home-action JS). Status-code assertions stay strict (200).
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { afterAll, describe, expect, it } from "vitest";

import { loadConfig, type LocalCoreConfig } from "../src/config.js";
import { createLocalCoreServer } from "../src/server.js";
import { LocalConfigStore } from "../src/store.js";

/* ------------------------------ test harness ------------------------------ */

const cleanups: Array<() => Promise<void>> = [];
const coreTokensByPort = new Map<number, string>();

function trackCleanup(fn: () => Promise<void>): void {
  cleanups.push(fn);
}

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
});

async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface CoreHandle {
  rootDir: string;
  dataDir: string;
  agentstoreHome: string;
  sessionsDir: string;
  config: LocalCoreConfig;
  store: LocalConfigStore;
  port: number;
  coreToken: string;
}

async function startCore(): Promise<CoreHandle> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "as-home-shell-"));
  const dataDir = path.join(rootDir, "data");
  const agentsDir = path.join(rootDir, "agents");
  await mkdir(agentsDir, { recursive: true });
  const agentstoreHome = path.join(rootDir, "agentstore-home");
  const sessionsDir = path.join(agentstoreHome, "sessions");
  const config: LocalCoreConfig = loadConfig({
    LOCAL_CORE_PORT: String(await closedPort()),
    LOCAL_CORE_CLOUD_URL: `http://127.0.0.1:${await closedPort()}`,
    LOCAL_CORE_DATA_DIR: dataDir,
    LOCAL_CORE_AGENTS_DIRS: agentsDir,
    AGENTSTORE_HOME: agentstoreHome,
  });
  const store = new LocalConfigStore(config.dataDir);
  await store.load();
  const server = createLocalCoreServer(config, store);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  // The factory generated core-token.txt before listen; read it back
  // from <dataDir>/core-token.txt exactly like a real local caller.
  // The token value itself is never logged or printed.
  const coreToken = (await readFile(path.join(dataDir, "core-token.txt"), "utf8")).trim();
  expect(coreToken).toMatch(/^[0-9a-f]{64}$/i);
  coreTokensByPort.set(port, coreToken);
  trackCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
  });
  return { rootDir, dataDir, agentstoreHome, sessionsDir, config, store, port, coreToken };
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: unknown;
}

function rawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
    /** null = send no core token; string = send it verbatim; undefined = the port's token. */
    coreToken?: string | null;
  },
): Promise<RawResponse> {
  const headers: Record<string, string> = {};
  const tokenForPort =
    options.coreToken === undefined ? coreTokensByPort.get(port) : options.coreToken;
  if (tokenForPort) headers["x-agentstore-core-token"] = tokenForPort;
  Object.assign(headers, options.headers ?? {});
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/* ------------------------------ home shell ------------------------------ */

describe("home shell contract", () => {
  it("GET / serves the home/chat shell markers", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, { path: "/" });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(core.coreToken);
    const html = res.text;

    // Hero prompt: pre-splice empty-transcript marker, or the
    // post-splice home-hero element once spliced into ui.ts.
    expect(
      html.includes('id="chat-transcript-empty"') || html.includes('id="home-prompt"'),
    ).toBe(true);

    // Suggestions: static class block pre-splice, or the
    // home-suggestions fragment id post-splice.
    expect(
      /class="[^"]*\bhome-suggestions\b/.test(html) ||
        html.includes('id="home-suggestions-fragment"'),
    ).toBe(true);

    expect(html).toContain("Ask AgentStore anything");
    expect(html).not.toContain('<header class="site-header"');

    // Codex Home nav: New chat / Search / Plugins / Automations, with
    // the Threads search field moved out of the sidebar (Search opens it).
    expect(html).toContain(">New chat</button>");
    expect(html).toContain(">Search</button>");
    expect(html).toContain(">Plugins</button>");
    expect(html).toContain(">Automations</button>");
    expect(html).not.toContain('id="dx-side-search"');

    // Sidebar sections: Projects above Chats, and the under-composer strip.
    const projectsIdx = html.indexOf(">Projects</h3>");
    const chatsIdx = html.indexOf(">Chats</h3>");
    expect(projectsIdx).toBeGreaterThanOrEqual(0);
    expect(chatsIdx).toBeGreaterThan(projectsIdx);
    expect(html).toContain('id="dx-composer-strip"');

    // sidebar-col wraps the tab-bar, and both precede the chat tab panel.
    const sidebarIdx = html.indexOf("sidebar-col");
    const tabBarIdx = html.indexOf("tab-bar");
    const tabChatIdx = html.indexOf("tab-chat");
    expect(sidebarIdx).toBeGreaterThanOrEqual(0);
    expect(tabBarIdx).toBeGreaterThan(sidebarIdx);
    expect(tabChatIdx).toBeGreaterThan(sidebarIdx);
    expect(tabChatIdx).toBeGreaterThan(tabBarIdx);

    // Send / attach controls carry their accessible names on the same tag.
    expect(
      /id="chat-send"[^>]*aria-label="Send message"|aria-label="Send message"[^>]*id="chat-send"/.test(
        html,
      ),
    ).toBe(true);
    expect(
      /id="chat-attach-button"[^>]*aria-label="Attach files"|aria-label="Attach files"[^>]*id="chat-attach-button"/.test(
        html,
      ),
    ).toBe(true);
  });

  it("GET /app.js serves the home prompt/actions wiring and session listing", async () => {
    const core = await startCore();
    const js = await rawRequest(core.port, { path: "/app.js" });
    expect(js.status).toBe(200);
    expect(js.text).not.toContain(core.coreToken);

    // Hero prompt text: hero JS post-splice (either the default text
    // or dxSetHomePrompt in /app.js), or the pre-splice CSS fallback
    // (.dx-transcript-empty::after carrying the same text in /app.css).
    const css = await rawRequest(core.port, { path: "/app.css" });
    expect(css.status).toBe(200);
    expect(
      js.text.includes("What should we build in") ||
        js.text.includes("dxSetHomePrompt") ||
        (css.text.includes("dx-transcript-empty::after") &&
          css.text.includes("What should we build in")),
    ).toBe(true);

    // Home actions: dx-home-action event post-splice, or the static
    // home-resume-latest wiring pre-splice.
    expect(
      js.text.includes("dx-home-action") || js.text.includes("home-resume-latest"),
    ).toBe(true);

    expect(js.text).toContain("/v1/sessions");
  });

  it("GET /app.css serves sidebar, dark-theme, and composer bottom-row styles", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, { path: "/app.css" });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(core.coreToken);
    expect(res.text).toContain(".sidebar-col");
    // Actual stylesheet quote style: :root[data-theme="dark"] { ... }
    expect(res.text).toContain('[data-theme="dark"]');
    expect(res.text).toContain(".dx-composer-bottom-row");
  });
});
