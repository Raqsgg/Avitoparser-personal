import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createAvitoCardsReadiness } from "../src/avito/avito-client.js";
import { AdapterRateLimitError } from "../src/domain/types.js";
import { type BiDiSocket, BiDiSession, buildZenUserJs, WarmZenPool } from "../src/transport/zen-bidi.js";

class MockSocket implements BiDiSocket {
  private readonly handlers = new Map<string, Array<(ev: { data: unknown }) => void>>();
  readonly sent: Array<Record<string, unknown>> = [];

  addEventListener(type: string, listener: (ev: { data: unknown }) => void): void {
    const arr = this.handlers.get(type) ?? [];
    arr.push(listener);
    this.handlers.set(type, arr);
  }

  emit(type: string, payload?: unknown): void {
    for (const h of this.handlers.get(type) ?? []) {
      h({ data: typeof payload === "string" ? payload : JSON.stringify(payload) });
    }
  }

  send(raw: string): void {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(msg);
    const id = msg.id as number;
    const method = msg.method as string;
    queueMicrotask(() => {
      if (method === "session.new") {
        this.emit("message", { id, result: {} });
      } else if (method === "browsingContext.getTree") {
        this.emit("message", { id, result: { contexts: [{ context: "ctx-1" }] } });
      } else if (method === "session.subscribe") {
        this.emit("message", { id, result: {} });
      } else if (method === "browsingContext.navigate") {
        this.emit("message", { id, result: { navigation: "nav-1" } });
        this.onNavigate?.();
      } else if (method === "script.evaluate") {
        this.onEvaluate?.(id);
      } else {
        this.emit("message", { id, result: {} });
      }
    });
  }

  onNavigate?: () => void;
  onEvaluate?: (id: number) => void;

  close(): void {
    this.emit("close", {});
  }
}

test("BiDiTab resolves HTTP 439 PoW redirect to 200 and fails fast on 403", async () => {
  const sock = new MockSocket();
  const session = new BiDiSession(sock);
  const tab = await session.openTab(new Set(["www.avito.ru"]));

  let evalCalls = 0;
  sock.onNavigate = () => {
    sock.emit("message", {
      method: "network.responseStarted",
      params: {
        context: "ctx-1",
        navigation: "nav-1",
        request: { destination: "document" },
        response: { url: "https://www.avito.ru/all", status: 439, headers: [] },
      },
    });
  };
  sock.onEvaluate = (id) => {
    evalCalls += 1;
    if (evalCalls === 1) {
      sock.emit("message", {
        method: "network.responseStarted",
        params: {
          context: "ctx-1",
          navigation: "nav-2",
          request: { destination: "document" },
          response: { url: "https://www.avito.ru/all", status: 200, headers: [] },
        },
      });
      sock.emit("message", { id, result: { type: "success", result: { value: JSON.stringify({ ready: false }) } } });
    } else {
      sock.emit("message", { id, result: { type: "success", result: { value: JSON.stringify({ ready: true }) } } });
    }
  };

  const result = await tab.readUntil<{ ready: boolean }>(
    "https://www.avito.ru/all",
    "...",
    (d, status) => status === 200 && d.ready,
    { pollIntervalMs: 10, timeoutMs: 500 },
  );
  assert.equal(result.ready, true);

  sock.onNavigate = () => {
    sock.emit("message", {
      method: "network.responseStarted",
      params: {
        context: "ctx-1",
        navigation: "nav-3",
        request: { destination: "document" },
        response: { url: "https://www.avito.ru/all", status: 403, headers: [] },
      },
    });
  };
  await assert.rejects(
    () => tab.readUntil("https://www.avito.ru/all", "...", () => false, { pollIntervalMs: 10, timeoutMs: 500 }),
    (err) => err instanceof AdapterRateLimitError && err.statusCode === 403,
  );
});

test("WarmZenPool runPrioritized executes high-priority search tasks before queued low-priority details", async () => {
  const pool = new WarmZenPool();
  const order: string[] = [];

  const first = pool.runPrioritized("k1", "low", 0, async () => {
    order.push("low-1-start");
    await delay(25);
    order.push("low-1-end");
  });
  const queuedLow = pool.runPrioritized("k1", "low", 0, async () => {
    order.push("low-2");
  });
  const queuedHigh = pool.runPrioritized("k1", "high", 0, async () => {
    order.push("high-search");
  });

  await Promise.all([first, queuedLow, queuedHigh]);
  assert.deepEqual(order, ["low-1-start", "low-1-end", "high-search", "low-2"]);
});

test("createAvitoCardsReadiness stabilizes partial DOM renders (<40) and returns immediately on >=40 cards", () => {
  const fast = createAvitoCardsReadiness(false);
  assert.equal(fast({ entries: [{ id: "1" } as never], loaded: false }, 200), false);
  assert.equal(fast({ entries: [{ id: "1" } as never], loaded: false }, 200), true);

  const mid = createAvitoCardsReadiness(false);
  assert.equal(
    mid({ entries: Array.from({ length: 15 }, (_, i) => ({ id: String(i) }) as never), loaded: true }, 200),
    false,
  );
  assert.equal(
    mid({ entries: Array.from({ length: 15 }, (_, i) => ({ id: String(i) }) as never), loaded: true }, 200),
    true,
  );

  const fullFast = createAvitoCardsReadiness(false);
  assert.equal(
    fullFast({ entries: Array.from({ length: 40 }, (_, i) => ({ id: String(i) }) as never) }, 200),
    true,
  );

  const emptyLoaded = createAvitoCardsReadiness(false);
  assert.equal(emptyLoaded({ entries: [], empty: true, loaded: true }, 200), true);

  const baseline = createAvitoCardsReadiness(true);
  assert.equal(baseline({ entries: [{ id: "1" } as never], loaded: false }, 200), false);
  assert.equal(baseline({ entries: [{ id: "1" } as never], loaded: true }, 200), true);
});

test("buildZenUserJs disables Firefox/Zen auto-updates while preserving proxy prefs", () => {
  const direct = buildZenUserJs();
  assert.match(direct, /user_pref\("app\.update\.enabled", false\);/);
  assert.match(direct, /user_pref\("app\.update\.auto", false\);/);
  assert.match(direct, /user_pref\("app\.update\.background\.enabled", false\);/);
  assert.match(direct, /user_pref\("dom\.webdriver\.enabled", false\);/);
  assert.match(direct, /user_pref\("intl\.accept_languages", "ru-RU, ru, en-US, en"\);/);
  assert.match(direct, /user_pref\("intl\.locale\.requested", "ru-RU"\);/);
  assert.match(direct, /user_pref\("browser\.sessionhistory\.max_total_viewers", 0\);/);
  assert.match(direct, /user_pref\("browser\.sessionhistory\.max_entries", 5\);/);
  assert.match(direct, /user_pref\("network\.proxy\.type", 0\);/);
  assert.doesNotMatch(direct, /permissions\.default\.image/);

  const socks = buildZenUserJs("socks5://127.0.0.1:1080");
  assert.match(socks, /user_pref\("app\.update\.enabled", false\);/);
  assert.match(socks, /user_pref\("dom\.webdriver\.enabled", false\);/);
  assert.match(socks, /user_pref\("network\.proxy\.socks", "127\.0\.0\.1"\);/);
});

test("BiDiSession installs webdriver preload script, BiDiTab captures diagnostic headers, and readUntil guards against stale DOM", async () => {
  const sock = new MockSocket();
  const session = new BiDiSession(sock);
  const tab = await session.openTab(new Set(["www.avito.ru"]));

  const preloadCmd = sock.sent.find((m) => m.method === "script.addPreloadScript");
  assert.ok(preloadCmd);
  const fnDecl = String((preloadCmd.params as Record<string, unknown>)?.functionDeclaration ?? "");
  assert.match(fnDecl, /Navigator\.prototype/);
  assert.match(fnDecl, /webdriver/);

  await tab.markStale();
  const staleCmd = sock.sent.find(
    (m) => m.method === "script.evaluate" && String((m.params as Record<string, unknown>)?.expression).includes("__avitoPrevNav = 1"),
  );
  assert.ok(staleCmd);

  let snippetCalled = false;
  sock.onNavigate = () => {
    sock.emit("message", {
      method: "network.responseStarted",
      params: {
        context: "ctx-1",
        navigation: "nav-hdr",
        request: { destination: "document" },
        response: {
          url: "https://www.avito.ru/all",
          status: 200,
          headers: [
            { name: "Server", value: { value: "qrator" } },
            { name: "Retry-After", value: { value: "120" } },
            { name: "X-RateLimit-Remaining", value: { value: "0" } },
            { name: "Set-Cookie", value: { value: "secret=1" } },
          ],
        },
      },
    });
  };
  sock.onEvaluate = (id) => {
    const lastEval = [...sock.sent].reverse().find((m) => m.id === id);
    const expr = String((lastEval?.params as Record<string, unknown>)?.expression ?? "");
    if (expr.includes("document.title")) {
      snippetCalled = true;
      sock.emit("message", { id, result: { type: "success", result: { value: JSON.stringify("Доступ ограничен") } } });
      return;
    }
    assert.match(expr, /globalThis\.__avitoPrevNav \? null :/);
    sock.emit("message", { id, result: { type: "success", result: { value: JSON.stringify({ ok: true }) } } });
  };

  const out = await tab.readUntil<{ ok: boolean }>(
    "https://www.avito.ru/all",
    "__TARGET_EXPR__",
    (d, status) => status === 200 && d.ok,
    { pollIntervalMs: 10, timeoutMs: 500 },
  );
  assert.equal(out.ok, true);
  assert.deepEqual(tab.responseHeaders, {
    server: "qrator",
    "retry-after": "120",
    "x-ratelimit-remaining": "0",
  });
  const snippet = await tab.readRefusalSnippet();
  assert.equal(snippetCalled, true);
  assert.equal(snippet, "Доступ ограничен");
});
