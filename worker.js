import { DurableObject } from "cloudflare:workers";

const APP_VERSION = "20261207-2";

const DEFAULT_SETTINGS = {
  title: "Antrian main",
  wsLabel: "WS 9",
  showWsBadge: true,
  showTimer: false,
  showDailyIncome: true,
  minHvAmount: 15000,
  minOptesAmount: 20000,
  minVipAmount: 50000,
  maxOverlayRows: 6,
  requireGameId: true,
  isClosed: false,
  webhookToken: ""
};

function getTodayWib() {
  return new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function createEmptyDailyStats(dateWib = getTodayWib()) {
  return {
    dateWib,
    totalAll: 0,
    totalQueue: 0,
    countAll: 0,
    countQueue: 0,
    hvCount: 0,
    optesCount: 0,
    vipCount: 0
  };
}

const TIER_PRIORITY = { vip: 0, optes: 1, hv: 2 };

function parseAmount(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(raw);
  if (typeof raw === "string") {
    const digits = raw.replace(/[^\d]/g, "");
    return digits ? Number(digits) : 0;
  }
  return 0;
}

function formatRupiah(num) {
  return "Rp " + Number(num || 0).toLocaleString("id-ID");
}

function parseDonationMessage(message) {
  const clean = String(message || "").trim();
  if (!clean) return { gameId: "", requestTag: "" };

  const idMatch = clean.match(/\b(\d{5,15}(?:\s*\(\d{2,6}\))?)\b/);
  let gameId = "";
  let rest = clean;

  if (idMatch) {
    gameId = idMatch[1].replace(/\s+/g, " ").trim();
    rest = clean.replace(idMatch[0], " ");
  }

  rest = rest
    .replace(/\b(id\s*game|id|uid|ign|req|request|optes|hv|vip)\b\s*[:=\-]?\s*/gi, " ")
    .replace(/^[\s|,\-\/:;]+|[\s|,\-\/:;]+$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  let requestTag = "";
  if (rest) {
    requestTag = rest.length > 24 ? `${rest.slice(0, 24).trim()}...` : rest;
    if (requestTag.length <= 14 && !/\s/.test(requestTag)) {
      requestTag = requestTag.toUpperCase();
    }
  }

  return { gameId, requestTag };
}

function sortQueue(items) {
  const playing = items.filter((item) => item.status === "playing");
  const waiting = items.filter((item) => item.status !== "playing");

  waiting.sort((a, b) => {
    const aPri = TIER_PRIORITY[a.tier] ?? 99;
    const bPri = TIER_PRIORITY[b.tier] ?? 99;
    if (aPri !== bPri) return aPri - bPri;

    const aOrder = typeof a.sortOrder === "number" ? a.sortOrder : a.createdAt;
    const bOrder = typeof b.sortOrder === "number" ? b.sortOrder : b.createdAt;
    return aOrder - bOrder;
  });

  return [...playing, ...waiting];
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*"
    }
  });
}

function extractWebhookToken(request, url, body) {
  const headers = request.headers;
  const authHeader = headers.get("authorization") || "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : authHeader.trim();

  return (
    headers.get("x-sociabuzz-webhook-token") ||
    headers.get("x-webhook-token") ||
    headers.get("webhook-token") ||
    headers.get("x-callback-token") ||
    bearer ||
    url.searchParams.get("token") ||
    body?.token ||
    ""
  ).trim();
}

async function readBody(request) {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    const params = new URLSearchParams(text);
    if ([...params.keys()].length > 0) {
      return Object.fromEntries(params.entries());
    }
    throw new Error("Format JSON tidak valid");
  }
}

export class QueueRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sseWriters = new Set();
    this.encoder = new TextEncoder();

    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS kv_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);
    });
  }

  loadState() {
    const today = getTodayWib();
    const rows = [...this.ctx.storage.sql.exec("SELECT value FROM kv_state WHERE key = 'app'")];
    if (rows.length > 0) {
      try {
        const parsed = JSON.parse(rows[0].value);
        const daily = parsed.dailyStats && parsed.dailyStats.dateWib === today
          ? { ...createEmptyDailyStats(today), ...parsed.dailyStats }
          : createEmptyDailyStats(today);
        return {
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
          queue: Array.isArray(parsed.queue) ? parsed.queue : [],
          logs: Array.isArray(parsed.logs) ? parsed.logs : [],
          dailyStats: daily
        };
      } catch {
        // fallback ke default
      }
    }
    return {
      settings: { ...DEFAULT_SETTINGS },
      queue: [],
      logs: [],
      dailyStats: createEmptyDailyStats(today)
    };
  }

  ensureTodayStats(state) {
    const today = getTodayWib();
    if (!state.dailyStats || state.dailyStats.dateWib !== today) {
      state.dailyStats = createEmptyDailyStats(today);
    }
  }

  recordDailyIncome(state, numericAmount, queueTier) {
    this.ensureTodayStats(state);
    if (numericAmount <= 0) return;
    state.dailyStats.totalAll += numericAmount;
    state.dailyStats.countAll += 1;
    if (queueTier === "vip" || queueTier === "optes" || queueTier === "hv") {
      state.dailyStats.totalQueue += numericAmount;
      state.dailyStats.countQueue += 1;
      state.dailyStats[`${queueTier}Count`] = (state.dailyStats[`${queueTier}Count`] || 0) + 1;
    }
  }

  saveState(state) {
    this.ensureTodayStats(state);
    state.queue = sortQueue(state.queue);
    if (state.queue.length > 0 && !state.queue.some((item) => item.status === "playing")) {
      state.queue[0].status = "playing";
      state.queue[0].startedAt = state.queue[0].startedAt || Date.now();
    }
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv_state (key, value) VALUES ('app', ?)",
      JSON.stringify(state)
    );
    this.broadcast(state);
  }

  getPublicState(state) {
    this.ensureTodayStats(state);
    return {
      appVersion: APP_VERSION,
      settings: {
        ...state.settings,
        hasWebhookToken: Boolean(state.settings.webhookToken)
      },
      queue: sortQueue(state.queue),
      logs: state.logs.slice(0, 30),
      dailyStats: state.dailyStats
    };
  }

  broadcast(state) {
    const chunk = this.encoder.encode(`event: state\ndata: ${JSON.stringify(this.getPublicState(state))}\n\n`);
    for (const writer of this.sseWriters) {
      writer.write(chunk).catch(() => {
        this.sseWriters.delete(writer);
      });
    }
  }

  resolveTier(numericAmount, settings) {
    if (numericAmount < settings.minHvAmount) return null;
    if (numericAmount >= settings.minVipAmount) return "vip";
    if (numericAmount >= settings.minOptesAmount) return "optes";
    return "hv";
  }

  enqueueDonation(state, { supporter, amount, message, transactionId, source }) {
    const numericAmount = parseAmount(amount);

    if (transactionId) {
      const duplicate =
        state.queue.some((q) => q.transactionId === transactionId) ||
        state.logs.some((l) => l.transactionId === transactionId && l.accepted);
      if (duplicate) {
        state.logs.unshift({
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          source,
          transactionId,
          supporter: String(supporter || "Anonim"),
          amount: numericAmount,
          message: String(message || ""),
          accepted: false,
          tier: "duplicate",
          note: "Duplikat / Test Notifikasi (ID transaksi sudah tercatat sebelumnya)"
        });
        state.logs = state.logs.slice(0, 50);
        this.saveState(state);
        return { accepted: false, reason: "Transaksi duplikat (sudah masuk sebelumnya)" };
      }
    }

    if (state.settings.isClosed) {
      this.recordDailyIncome(state, numericAmount, null);
      state.logs.unshift({
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        source,
        transactionId: transactionId || null,
        supporter: String(supporter || "Anonim"),
        amount: numericAmount,
        message: String(message || ""),
        accepted: false,
        tier: "closed",
        note: "Antrian sedang CLOSED — donasi tidak masuk antrian"
      });
      state.logs = state.logs.slice(0, 50);
      this.saveState(state);
      return { accepted: false, reason: "Antrian sedang ditutup (CLOSED)" };
    }

    const tier = this.resolveTier(numericAmount, state.settings);
    if (!tier) {
      this.recordDailyIncome(state, numericAmount, null);
      state.logs.unshift({
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        source,
        transactionId: transactionId || null,
        supporter,
        amount: numericAmount,
        message,
        accepted: false,
        tier: "below_min",
        note: `Di bawah minimal (${formatRupiah(state.settings.minHvAmount)}) — tidak masuk antrian`
      });
      state.logs = state.logs.slice(0, 50);
      this.saveState(state);
      return {
        accepted: false,
        reason: `Nominal ${formatRupiah(numericAmount)} di bawah minimal antrian (${formatRupiah(state.settings.minHvAmount)})`
      };
    }

    const parsed = parseDonationMessage(message);
    if (state.settings.requireGameId && !parsed.gameId) {
      this.recordDailyIncome(state, numericAmount, null);
      state.logs.unshift({
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        source,
        transactionId: transactionId || null,
        supporter,
        amount: numericAmount,
        message,
        accepted: false,
        tier: "no_id",
        note: "Tidak ada ID Game — dianggap donasi biasa (tidak masuk antrian)"
      });
      state.logs = state.logs.slice(0, 50);
      this.saveState(state);
      return {
        accepted: false,
        reason: "Tidak ada ID Game di pesan — dianggap donasi biasa (tidak masuk antrian)"
      };
    }

    this.recordDailyIncome(state, numericAmount, tier);

    const now = Date.now();
    const hasPlaying = state.queue.some((item) => item.status === "playing");

    const newEntry = {
      id: crypto.randomUUID(),
      transactionId: transactionId || null,
      name: String(supporter || "Anonim").trim() || "Anonim",
      gameId: parsed.gameId,
      requestTag: parsed.requestTag,
      rawMessage: String(message || "").trim(),
      amount: numericAmount,
      tier,
      status: hasPlaying ? "waiting" : "playing",
      createdAt: now,
      sortOrder: now,
      startedAt: hasPlaying ? null : now,
      source: source || "sociabuzz"
    };

    const label = tier === "vip" ? "VIP (Prioritas)" : tier === "optes" ? "OPTES" : "HV";
    state.queue.push(newEntry);
    state.logs.unshift({
      id: crypto.randomUUID(),
      timestamp: now,
      source,
      transactionId: transactionId || null,
      supporter: newEntry.name,
      amount: numericAmount,
      message: newEntry.rawMessage,
      accepted: true,
      tier,
      note: `Masuk antrian ${label}`
    });
    state.logs = state.logs.slice(0, 50);

    this.saveState(state);
    return { accepted: true, entry: newEntry };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const state = this.loadState();

    if (request.method === "GET" && pathname === "/api/state") {
      return jsonResponse(this.getPublicState(state));
    }

    if (request.method === "GET" && pathname === "/api/events") {
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      this.sseWriters.add(writer);

      const initial = this.encoder.encode(`event: state\ndata: ${JSON.stringify(this.getPublicState(state))}\n\n`);
      writer.write(initial).catch(() => this.sseWriters.delete(writer));

      const pingTimer = setInterval(() => {
        writer.write(this.encoder.encode(": ping\n\n")).catch(() => {
          clearInterval(pingTimer);
          this.sseWriters.delete(writer);
        });
      }, 20000);

      request.signal?.addEventListener("abort", () => {
        clearInterval(pingTimer);
        this.sseWriters.delete(writer);
        writer.close().catch(() => {});
      });

      return new Response(readable, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

    if (request.method === "POST" && pathname === "/api/webhook/sociabuzz") {
      try {
        const body = await readBody(request);
        const expectedToken = (state.settings.webhookToken || "").trim();
        if (expectedToken) {
          const incomingToken = extractWebhookToken(request, url, body);
          if (incomingToken !== expectedToken) {
            state.logs.unshift({
              id: crypto.randomUUID(),
              timestamp: Date.now(),
              source: "sociabuzz",
              supporter: "-",
              amount: 0,
              message: "Token webhook tidak cocok",
              accepted: false,
              tier: "rejected",
              note: "Ditolak: Webhook Token salah"
            });
            state.logs = state.logs.slice(0, 50);
            this.saveState(state);
            return jsonResponse({ ok: false, error: "Invalid webhook token" }, 401);
          }
        }

        const payload = body && typeof body.data === "object" && body.data !== null ? body.data : body;
        const supporter =
          payload.supporter ||
          payload.supporter_name ||
          payload.donatorName ||
          payload.donor_name ||
          payload.name ||
          "Anonim";
        const amount = payload.amount_raw ?? payload.amount ?? payload.amount_settled ?? payload.price ?? 0;
        const message = payload.message || payload.note || payload.comment || "";
        const transactionId = payload.id || payload.transaction_id || payload.order_id || null;

        if (payload.test === true && parseAmount(amount) === 0) {
          state.logs.unshift({
            id: crypto.randomUUID(),
            timestamp: Date.now(),
            source: "sociabuzz",
            supporter: "SociaBuzz Test",
            amount: 0,
            message: "Test Notification berhasil diterima",
            accepted: false,
            tier: "test",
            note: "Koneksi webhook OK"
          });
          state.logs = state.logs.slice(0, 50);
          this.saveState(state);
          return jsonResponse({ ok: true, message: "Test notification received" });
        }

        const result = this.enqueueDonation(state, {
          supporter,
          amount,
          message,
          transactionId,
          source: "sociabuzz"
        });
        return jsonResponse({ ok: true, ...result });
      } catch (err) {
        state.logs.unshift({
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          source: "sociabuzz",
          supporter: "Error",
          amount: 0,
          message: err.message,
          accepted: false,
          tier: "error",
          note: "Gagal memproses webhook"
        });
        state.logs = state.logs.slice(0, 50);
        this.saveState(state);
        return jsonResponse({ ok: false, error: err.message }, 400);
      }
    }

    if (request.method === "POST" && pathname.startsWith("/api/admin/")) {
      try {
        const body = await readBody(request);

        if (pathname === "/api/admin/next") {
          const sorted = sortQueue(state.queue);
          const playingIndex = sorted.findIndex((item) => item.status === "playing");
          if (playingIndex !== -1) sorted.splice(playingIndex, 1);
          else if (sorted.length > 0) sorted.shift();

          state.queue = sorted;
          if (state.queue.length > 0) {
            state.queue[0].status = "playing";
            state.queue[0].startedAt = Date.now();
          }
          this.saveState(state);
          return jsonResponse({ ok: true, state: this.getPublicState(state) });
        }

        if (pathname === "/api/admin/add") {
          const name = String(body.name || "").trim();
          if (!name) return jsonResponse({ ok: false, error: "Nama pemain wajib diisi" }, 400);

          const tier = ["vip", "optes", "hv"].includes(body.tier) ? body.tier : "optes";
          const defaultAmount =
            tier === "vip"
              ? state.settings.minVipAmount
              : tier === "optes"
                ? state.settings.minOptesAmount
                : state.settings.minHvAmount;

          const now = Date.now();
          const hasPlaying = state.queue.some((item) => item.status === "playing");
          const entry = {
            id: crypto.randomUUID(),
            transactionId: null,
            name,
            gameId: String(body.gameId || "").trim(),
            requestTag: String(body.requestTag || "").trim(),
            rawMessage: "",
            amount: parseAmount(body.amount) || defaultAmount,
            tier,
            status: hasPlaying ? "waiting" : "playing",
            createdAt: now,
            sortOrder: now,
            startedAt: hasPlaying ? null : now,
            source: "manual"
          };
          state.queue.push(entry);
          this.saveState(state);
          return jsonResponse({ ok: true, entry });
        }

        if (pathname === "/api/admin/update") {
          const item = state.queue.find((q) => q.id === body.id);
          if (!item) return jsonResponse({ ok: false, error: "Pemain tidak ditemukan" }, 404);

          if (typeof body.name === "string" && body.name.trim()) item.name = body.name.trim();
          if (typeof body.gameId === "string") item.gameId = body.gameId.trim();
          if (typeof body.requestTag === "string") item.requestTag = body.requestTag.trim();
          if (["vip", "optes", "hv"].includes(body.tier)) item.tier = body.tier;
          if (body.status === "playing") {
            for (const q of state.queue) {
              if (q.status === "playing" && q.id !== item.id) {
                q.status = "waiting";
                q.startedAt = null;
              }
            }
            item.status = "playing";
            item.startedAt = Date.now();
          }
          this.saveState(state);
          return jsonResponse({ ok: true, item });
        }

        if (pathname === "/api/admin/move") {
          const sorted = sortQueue(state.queue);
          const item = sorted.find((q) => q.id === body.id);
          if (!item || item.status === "playing") {
            return jsonResponse({ ok: false, error: "Tidak bisa memindahkan item ini" }, 400);
          }

          const sameTier = sorted.filter((q) => q.status !== "playing" && q.tier === item.tier);
          const idx = sameTier.findIndex((q) => q.id === item.id);
          const swapIdx = body.direction === "up" ? idx - 1 : idx + 1;

          if (swapIdx >= 0 && swapIdx < sameTier.length) {
            sameTier.forEach((q, i) => {
              q.sortOrder = i * 1000;
            });
            const temp = sameTier[idx].sortOrder;
            sameTier[idx].sortOrder = sameTier[swapIdx].sortOrder;
            sameTier[swapIdx].sortOrder = temp;
            this.saveState(state);
          }
          return jsonResponse({ ok: true });
        }

        if (pathname === "/api/admin/remove") {
          state.queue = body.clearAll ? [] : state.queue.filter((q) => q.id !== body.id);
          this.saveState(state);
          return jsonResponse({ ok: true });
        }

        if (pathname === "/api/admin/settings") {
          const s = state.settings;
          if (typeof body.title === "string") s.title = body.title.trim() || "Antrian main";
          if (typeof body.wsLabel === "string") s.wsLabel = body.wsLabel.trim();
          if (typeof body.showWsBadge === "boolean") s.showWsBadge = body.showWsBadge;
          if (typeof body.showTimer === "boolean") s.showTimer = body.showTimer;
          if (typeof body.showDailyIncome === "boolean") s.showDailyIncome = body.showDailyIncome;
          if (body.minHvAmount !== undefined) s.minHvAmount = Math.max(1000, parseAmount(body.minHvAmount));
          if (body.minOptesAmount !== undefined) s.minOptesAmount = Math.max(s.minHvAmount, parseAmount(body.minOptesAmount));
          if (body.minVipAmount !== undefined) s.minVipAmount = Math.max(s.minOptesAmount, parseAmount(body.minVipAmount));
          if (body.maxOverlayRows !== undefined) s.maxOverlayRows = Math.min(15, Math.max(2, Number(body.maxOverlayRows) || 6));
          if (typeof body.requireGameId === "boolean") s.requireGameId = body.requireGameId;
          if (typeof body.isClosed === "boolean") s.isClosed = body.isClosed;
          if (typeof body.webhookToken === "string") s.webhookToken = body.webhookToken.trim();
          this.saveState(state);
          return jsonResponse({ ok: true, state: this.getPublicState(state) });
        }

        if (pathname === "/api/admin/simulate") {
          const result = this.enqueueDonation(state, {
            supporter: body.supporter || "Tester",
            amount: body.amount ?? state.settings.minOptesAmount,
            message: body.message || "2490610800 NINJAYU",
            transactionId: null,
            source: "simulasi"
          });
          return jsonResponse({ ok: true, ...result });
        }

        if (pathname === "/api/admin/clear-logs") {
          state.logs = [];
          this.saveState(state);
          return jsonResponse({ ok: true });
        }

        if (pathname === "/api/admin/reset-daily") {
          state.dailyStats = createEmptyDailyStats(getTodayWib());
          this.saveState(state);
          return jsonResponse({ ok: true, dailyStats: state.dailyStats });
        }

        return jsonResponse({ ok: false, error: "Endpoint admin tidak ditemukan" }, 404);
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message }, 400);
      }
    }

    return new Response("Not Found", { status: 404 });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Sociabuzz-Webhook-Token, X-Webhook-Token"
        }
      });
    }

    if (pathname === "/health") {
      return jsonResponse({ ok: true, status: "up", runtime: "cloudflare-workers" });
    }

    if (pathname.startsWith("/api/")) {
      const rawRoom = url.searchParams.get("room") || "main-queue";
      const roomName = rawRoom.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32) || "main-queue";
      const id = env.QUEUE_ROOM.idFromName(roomName);
      const stub = env.QUEUE_ROOM.get(id);
      return stub.fetch(request);
    }

    if (pathname === "/" || pathname === "/admin") {
      const assetUrl = new URL("/admin.html", url.origin);
      const res = await env.ASSETS.fetch(new Request(assetUrl, request));
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
      return new Response(res.body, { status: res.status, headers });
    }

    if (pathname === "/overlay") {
      const assetUrl = new URL("/overlay.html", url.origin);
      const res = await env.ASSETS.fetch(new Request(assetUrl, request));
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
      return new Response(res.body, { status: res.status, headers });
    }

    if (pathname === "/income") {
      const assetUrl = new URL("/income.html", url.origin);
      const res = await env.ASSETS.fetch(new Request(assetUrl, request));
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
      return new Response(res.body, { status: res.status, headers });
    }

    return env.ASSETS.fetch(request);
  }
};
