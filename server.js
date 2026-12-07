const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const DEFAULT_STATE = {
  settings: {
    title: 'Antrian main',
    wsLabel: 'WS 9',
    showWsBadge: true,
    showTimer: false,
    showDailyIncome: true,
    minHvAmount: 15000,
    minOptesAmount: 20000,
    minVipAmount: 50000,
    maxOverlayRows: 6,
    requireGameId: true,
    isClosed: false,
    webhookToken: ''
  },
  queue: [],
  logs: []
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

const TIER_PRIORITY = {
  vip: 0,
  optes: 1,
  hv: 2
};

let state = loadState();
const sseClients = new Set();

function loadState() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      const savedSettings = parsed.settings || {};
      // Migrasi dari versi lama jika masih pakai minRegularAmount
      if (savedSettings.minRegularAmount !== undefined && savedSettings.minOptesAmount === undefined) {
        savedSettings.minOptesAmount = savedSettings.minRegularAmount;
      }
      const today = getTodayWib();
      const daily = parsed.dailyStats && parsed.dailyStats.dateWib === today
        ? { ...createEmptyDailyStats(today), ...parsed.dailyStats }
        : createEmptyDailyStats(today);
      return {
        settings: { ...DEFAULT_STATE.settings, ...savedSettings },
        queue: Array.isArray(parsed.queue) ? parsed.queue.map(normalizeEntryTier) : [],
        logs: Array.isArray(parsed.logs) ? parsed.logs : [],
        dailyStats: daily
      };
    }
  } catch (err) {
    console.error('Gagal membaca data.json, pakai default:', err.message);
  }
  return { ...JSON.parse(JSON.stringify(DEFAULT_STATE)), dailyStats: createEmptyDailyStats() };
}

function ensureTodayStats() {
  const today = getTodayWib();
  if (!state.dailyStats || state.dailyStats.dateWib !== today) {
    state.dailyStats = createEmptyDailyStats(today);
  }
}

function recordDailyIncome(numericAmount, queueTier) {
  ensureTodayStats();
  if (numericAmount <= 0) return;
  state.dailyStats.totalAll += numericAmount;
  state.dailyStats.countAll += 1;
  if (queueTier === 'vip' || queueTier === 'optes' || queueTier === 'hv') {
    state.dailyStats.totalQueue += numericAmount;
    state.dailyStats.countQueue += 1;
    state.dailyStats[`${queueTier}Count`] = (state.dailyStats[`${queueTier}Count`] || 0) + 1;
  }
}

function normalizeEntryTier(entry) {
  if (entry && entry.tier === 'regular') {
    return { ...entry, tier: 'optes' };
  }
  return entry;
}

function saveState() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (err) {
    console.error('Gagal menyimpan data.json:', err.message);
  }
}

function broadcastState() {
  const payload = `event: state\ndata: ${JSON.stringify(getPublicState())}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function getPublicState() {
  ensureTodayStats();
  return {
    settings: {
      ...state.settings,
      hasWebhookToken: Boolean(state.settings.webhookToken)
    },
    queue: sortQueue(state.queue),
    logs: state.logs.slice(0, 30),
    dailyStats: state.dailyStats
  };
}

/**
 * Mengurutkan antrian:
 * 1. Pemain yang statusnya 'playing' selalu di posisi #1.
 * 2. Pemain 'waiting' diurutkan berdasarkan tier: VIP (50K) -> OPTES (20K) -> HV (15K).
 * 3. Sesama tier diurutkan FIFO (berdasarkan sortOrder / createdAt).
 */
function sortQueue(items) {
  const playing = items.filter((item) => item.status === 'playing');
  const waiting = items.filter((item) => item.status !== 'playing');

  waiting.sort((a, b) => {
    const aPri = TIER_PRIORITY[a.tier] ?? 99;
    const bPri = TIER_PRIORITY[b.tier] ?? 99;
    if (aPri !== bPri) return aPri - bPri;

    const aOrder = typeof a.sortOrder === 'number' ? a.sortOrder : a.createdAt;
    const bOrder = typeof b.sortOrder === 'number' ? b.sortOrder : b.createdAt;
    return aOrder - bOrder;
  });

  return [...playing, ...waiting];
}

function normalizeAndSave() {
  state.queue = sortQueue(state.queue);
  if (state.queue.length > 0 && !state.queue.some((item) => item.status === 'playing')) {
    state.queue[0].status = 'playing';
    state.queue[0].startedAt = state.queue[0].startedAt || Date.now();
  }
  saveState();
  broadcastState();
}

function parseAmount(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw);
  if (typeof raw === 'string') {
    const digits = raw.replace(/[^\d]/g, '');
    return digits ? Number(digits) : 0;
  }
  return 0;
}

/**
 * Mengekstrak ID game dan request/optes (misal "CHAOS") dari pesan donatur.
 */
function parseDonationMessage(message) {
  const clean = String(message || '').trim();
  if (!clean) return { gameId: '', requestTag: '' };

  const idMatch = clean.match(/\b(\d{5,15}(?:\s*\(\d{2,6}\))?)\b/);
  let gameId = '';
  let rest = clean;

  if (idMatch) {
    gameId = idMatch[1].replace(/\s+/g, ' ').trim();
    rest = clean.replace(idMatch[0], ' ');
  }

  rest = rest
    .replace(/\b(id\s*game|id|uid|ign|req|request|optes|hv|vip)\b\s*[:=\-]?\s*/gi, ' ')
    .replace(/^[\s|,\-\/:;]+|[\s|,\-\/:;]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  let requestTag = '';
  if (rest) {
    requestTag = rest.length > 24 ? `${rest.slice(0, 24).trim()}...` : rest;
    if (requestTag.length <= 14 && !/\s/.test(requestTag)) {
      requestTag = requestTag.toUpperCase();
    }
  }

  return { gameId, requestTag };
}

function addLog(entry) {
  state.logs.unshift({
    id: crypto.randomUUID(),
    timestamp: Date.now(),
    ...entry
  });
  state.logs = state.logs.slice(0, 50);
}

function resolveTier(numericAmount) {
  const { minHvAmount, minOptesAmount, minVipAmount } = state.settings;
  if (numericAmount < minHvAmount) return null;
  if (numericAmount >= minVipAmount) return 'vip';
  if (numericAmount >= minOptesAmount) return 'optes';
  return 'hv';
}

function tierLabel(tier) {
  if (tier === 'vip') return 'VIP (Prioritas)';
  if (tier === 'optes') return 'OPTES';
  return 'HV';
}

function enqueueDonation({ supporter, amount, message, transactionId, source }) {
  const numericAmount = parseAmount(amount);
  const { minHvAmount } = state.settings;

  if (transactionId) {
    const duplicate = state.queue.some((q) => q.transactionId === transactionId) ||
      state.logs.some((l) => l.transactionId === transactionId && l.accepted);
    if (duplicate) {
      return { accepted: false, reason: 'Transaksi duplikat (sudah masuk sebelumnya)' };
    }
  }

  if (state.settings.isClosed) {
    recordDailyIncome(numericAmount, null);
    addLog({
      source,
      transactionId: transactionId || null,
      supporter: String(supporter || 'Anonim'),
      amount: numericAmount,
      message: String(message || ''),
      accepted: false,
      tier: 'closed',
      note: 'Antrian sedang CLOSED — donasi tidak masuk antrian'
    });
    saveState();
    broadcastState();
    return { accepted: false, reason: 'Antrian sedang ditutup (CLOSED)' };
  }

  const tier = resolveTier(numericAmount);
  if (!tier) {
    recordDailyIncome(numericAmount, null);
    addLog({
      source,
      transactionId: transactionId || null,
      supporter,
      amount: numericAmount,
      message,
      accepted: false,
      tier: 'below_min',
      note: `Di bawah minimal (${formatRupiah(minHvAmount)}) — tidak masuk antrian`
    });
    saveState();
    broadcastState();
    return {
      accepted: false,
      reason: `Nominal ${formatRupiah(numericAmount)} di bawah minimal antrian (${formatRupiah(minHvAmount)})`
    };
  }

  const parsed = parseDonationMessage(message);
  if (state.settings.requireGameId && !parsed.gameId) {
    recordDailyIncome(numericAmount, null);
    addLog({
      source,
      transactionId: transactionId || null,
      supporter,
      amount: numericAmount,
      message,
      accepted: false,
      tier: 'no_id',
      note: 'Tidak ada ID Game — dianggap donasi biasa (tidak masuk antrian)'
    });
    saveState();
    broadcastState();
    return {
      accepted: false,
      reason: 'Tidak ada ID Game di pesan — dianggap donasi biasa (tidak masuk antrian)'
    };
  }

  recordDailyIncome(numericAmount, tier);

  const now = Date.now();
  const hasPlaying = state.queue.some((item) => item.status === 'playing');

  const newEntry = {
    id: crypto.randomUUID(),
    transactionId: transactionId || null,
    name: String(supporter || 'Anonim').trim() || 'Anonim',
    gameId: parsed.gameId,
    requestTag: parsed.requestTag,
    rawMessage: String(message || '').trim(),
    amount: numericAmount,
    tier,
    status: hasPlaying ? 'waiting' : 'playing',
    createdAt: now,
    sortOrder: now,
    startedAt: hasPlaying ? null : now,
    source: source || 'sociabuzz'
  };

  state.queue.push(newEntry);
  addLog({
    source,
    transactionId: transactionId || null,
    supporter: newEntry.name,
    amount: numericAmount,
    message: newEntry.rawMessage,
    accepted: true,
    tier,
    note: `Masuk antrian ${tierLabel(tier)}`
  });

  normalizeAndSave();
  return { accepted: true, entry: newEntry };
}

function formatRupiah(num) {
  return 'Rp ' + Number(num || 0).toLocaleString('id-ID');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Payload terlalu besar'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const params = new URLSearchParams(raw);
        if ([...params.keys()].length > 0) {
          return resolve(Object.fromEntries(params.entries()));
        }
        reject(new Error('Format JSON tidak valid'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function extractWebhookToken(req, urlObj, body) {
  const headers = req.headers;
  const authHeader = headers['authorization'] || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : authHeader.trim();

  return (
    headers['x-sociabuzz-webhook-token'] ||
    headers['x-webhook-token'] ||
    headers['webhook-token'] ||
    headers['x-callback-token'] ||
    bearer ||
    urlObj.searchParams.get('token') ||
    body.token ||
    ''
  ).trim();
}

function serveStaticFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store'
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Sociabuzz-Webhook-Token, X-Webhook-Token'
    });
    return res.end();
  }

  if (req.method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, { ok: true, status: 'up' });
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/admin')) {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'admin.html'), 'text/html; charset=utf-8');
  }
  if (req.method === 'GET' && pathname === '/overlay') {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'overlay.html'), 'text/html; charset=utf-8');
  }
  if (req.method === 'GET' && pathname === '/income') {
    return serveStaticFile(res, path.join(PUBLIC_DIR, 'income.html'), 'text/html; charset=utf-8');
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    res.write(`event: state\ndata: ${JSON.stringify(getPublicState())}\n\n`);
    sseClients.add(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, getPublicState());
  }

  if (req.method === 'POST' && pathname === '/api/webhook/sociabuzz') {
    try {
      const body = await readJsonBody(req);
      const expectedToken = (state.settings.webhookToken || '').trim();
      if (expectedToken) {
        const incomingToken = extractWebhookToken(req, urlObj, body);
        if (incomingToken !== expectedToken) {
          addLog({
            source: 'sociabuzz',
            supporter: '-',
            amount: 0,
            message: 'Token webhook tidak cocok',
            accepted: false,
            tier: 'rejected',
            note: 'Ditolak: Webhook Token salah'
          });
          saveState();
          broadcastState();
          return sendJson(res, 401, { ok: false, error: 'Invalid webhook token' });
        }
      }

      const payload = body && typeof body.data === 'object' && body.data !== null ? body.data : body;
      const supporter =
        payload.supporter ||
        payload.supporter_name ||
        payload.donatorName ||
        payload.donor_name ||
        payload.name ||
        'Anonim';
      const amount =
        payload.amount_raw ??
        payload.amount ??
        payload.amount_settled ??
        payload.price ??
        0;
      const message = payload.message || payload.note || payload.comment || '';
      const transactionId = payload.id || payload.transaction_id || payload.order_id || null;

      if (payload.test === true && parseAmount(amount) === 0) {
        addLog({
          source: 'sociabuzz',
          supporter: 'SociaBuzz Test',
          amount: 0,
          message: 'Test Notification berhasil diterima',
          accepted: false,
          tier: 'test',
          note: 'Koneksi webhook OK'
        });
        saveState();
        broadcastState();
        return sendJson(res, 200, { ok: true, message: 'Test notification received' });
      }

      const result = enqueueDonation({
        supporter,
        amount,
        message,
        transactionId,
        source: 'sociabuzz'
      });

      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && pathname.startsWith('/api/admin/')) {
    try {
      const body = await readJsonBody(req);

      if (pathname === '/api/admin/next') {
        const sorted = sortQueue(state.queue);
        const playingIndex = sorted.findIndex((item) => item.status === 'playing');
        if (playingIndex !== -1) {
          sorted.splice(playingIndex, 1);
        } else if (sorted.length > 0) {
          sorted.shift();
        }
        state.queue = sorted;
        if (state.queue.length > 0) {
          state.queue[0].status = 'playing';
          state.queue[0].startedAt = Date.now();
        }
        normalizeAndSave();
        return sendJson(res, 200, { ok: true, state: getPublicState() });
      }

      if (pathname === '/api/admin/add') {
        const name = String(body.name || '').trim();
        if (!name) return sendJson(res, 400, { ok: false, error: 'Nama pemain wajib diisi' });

        const tier = ['vip', 'optes', 'hv'].includes(body.tier) ? body.tier : 'optes';
        const defaultAmount =
          tier === 'vip'
            ? state.settings.minVipAmount
            : tier === 'optes'
              ? state.settings.minOptesAmount
              : state.settings.minHvAmount;

        const now = Date.now();
        const hasPlaying = state.queue.some((item) => item.status === 'playing');
        const entry = {
          id: crypto.randomUUID(),
          transactionId: null,
          name,
          gameId: String(body.gameId || '').trim(),
          requestTag: String(body.requestTag || '').trim(),
          rawMessage: '',
          amount: parseAmount(body.amount) || defaultAmount,
          tier,
          status: hasPlaying ? 'waiting' : 'playing',
          createdAt: now,
          sortOrder: now,
          startedAt: hasPlaying ? null : now,
          source: 'manual'
        };
        state.queue.push(entry);
        normalizeAndSave();
        return sendJson(res, 200, { ok: true, entry });
      }

      if (pathname === '/api/admin/update') {
        const item = state.queue.find((q) => q.id === body.id);
        if (!item) return sendJson(res, 404, { ok: false, error: 'Pemain tidak ditemukan' });

        if (typeof body.name === 'string' && body.name.trim()) item.name = body.name.trim();
        if (typeof body.gameId === 'string') item.gameId = body.gameId.trim();
        if (typeof body.requestTag === 'string') item.requestTag = body.requestTag.trim();
        if (['vip', 'optes', 'hv'].includes(body.tier)) item.tier = body.tier;
        if (body.status === 'playing') {
          for (const q of state.queue) {
            if (q.status === 'playing' && q.id !== item.id) {
              q.status = 'waiting';
              q.startedAt = null;
            }
          }
          item.status = 'playing';
          item.startedAt = Date.now();
        }
        normalizeAndSave();
        return sendJson(res, 200, { ok: true, item });
      }

      if (pathname === '/api/admin/move') {
        const sorted = sortQueue(state.queue);
        const item = sorted.find((q) => q.id === body.id);
        if (!item || item.status === 'playing') {
          return sendJson(res, 400, { ok: false, error: 'Tidak bisa memindahkan item ini' });
        }

        const sameTier = sorted.filter((q) => q.status !== 'playing' && q.tier === item.tier);
        const idx = sameTier.findIndex((q) => q.id === item.id);
        const swapIdx = body.direction === 'up' ? idx - 1 : idx + 1;

        if (swapIdx >= 0 && swapIdx < sameTier.length) {
          sameTier.forEach((q, i) => {
            q.sortOrder = i * 1000;
          });
          const temp = sameTier[idx].sortOrder;
          sameTier[idx].sortOrder = sameTier[swapIdx].sortOrder;
          sameTier[swapIdx].sortOrder = temp;
          normalizeAndSave();
        }
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/admin/remove') {
        if (body.clearAll) {
          state.queue = [];
        } else {
          state.queue = state.queue.filter((q) => q.id !== body.id);
        }
        normalizeAndSave();
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/admin/settings') {
        const s = state.settings;
        if (typeof body.title === 'string') s.title = body.title.trim() || 'Antrian main';
        if (typeof body.wsLabel === 'string') s.wsLabel = body.wsLabel.trim();
        if (typeof body.showWsBadge === 'boolean') s.showWsBadge = body.showWsBadge;
        if (typeof body.showTimer === 'boolean') s.showTimer = body.showTimer;
        if (typeof body.showDailyIncome === 'boolean') s.showDailyIncome = body.showDailyIncome;
        if (body.minHvAmount !== undefined) s.minHvAmount = Math.max(1000, parseAmount(body.minHvAmount));
        if (body.minOptesAmount !== undefined) s.minOptesAmount = Math.max(s.minHvAmount, parseAmount(body.minOptesAmount));
        if (body.minVipAmount !== undefined) s.minVipAmount = Math.max(s.minOptesAmount, parseAmount(body.minVipAmount));
        if (body.maxOverlayRows !== undefined) s.maxOverlayRows = Math.min(15, Math.max(2, Number(body.maxOverlayRows) || 6));
        if (typeof body.requireGameId === 'boolean') s.requireGameId = body.requireGameId;
        if (typeof body.isClosed === 'boolean') s.isClosed = body.isClosed;
        if (typeof body.webhookToken === 'string') s.webhookToken = body.webhookToken.trim();

        saveState();
        broadcastState();
        return sendJson(res, 200, { ok: true, state: getPublicState() });
      }

      if (pathname === '/api/admin/simulate') {
        const result = enqueueDonation({
          supporter: body.supporter || 'Tester',
          amount: body.amount ?? state.settings.minOptesAmount,
          message: body.message || '2490610800 NINJAYU',
          transactionId: null,
          source: 'simulasi'
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/admin/clear-logs') {
        state.logs = [];
        saveState();
        broadcastState();
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/admin/reset-daily') {
        state.dailyStats = createEmptyDailyStats(getTodayWib());
        saveState();
        broadcastState();
        return sendJson(res, 200, { ok: true, dailyStats: state.dailyStats });
      }

      return sendJson(res, 404, { ok: false, error: 'Endpoint admin tidak ditemukan' });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('====================================================');
  console.log('  ANTRIAN LIVE STREAM + SOCIABUZZ SIAP DIGUNAKAN');
  console.log('====================================================');
  console.log(`  Port          : ${PORT}`);
  console.log(`  Panel Admin   : http://localhost:${PORT}/admin`);
  console.log(`  Overlay OBS   : http://localhost:${PORT}/overlay`);
  console.log(`  Webhook URL   : http://localhost:${PORT}/api/webhook/sociabuzz`);
  console.log('====================================================');
});
