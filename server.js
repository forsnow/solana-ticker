import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const ASSETS = [
  { symbol: 'BTC', name: 'Bitcoin', coinbase: 'BTC-USD', kraken: 'XXBTZUSD' },
  { symbol: 'ETH', name: 'Ethereum', coinbase: 'ETH-USD', kraken: 'XETHZUSD' },
  { symbol: 'SOL', name: 'Solana', coinbase: 'SOL-USD', kraken: 'SOLUSD' },
];

const marketState = {
  prices: {
    BTC: { symbol: 'BTC', name: 'Bitcoin', price: null, open24h: null, high24h: null, low24h: null, volume24h: null, change24h: null, changePct24h: null, updatedAt: 0 },
    ETH: { symbol: 'ETH', name: 'Ethereum', price: null, open24h: null, high24h: null, low24h: null, volume24h: null, change24h: null, changePct24h: null, updatedAt: 0 },
    SOL: { symbol: 'SOL', name: 'Solana', price: null, open24h: null, high24h: null, low24h: null, volume24h: null, change24h: null, changePct24h: null, updatedAt: 0 },
  },
  sparklines: {
    BTC: [],
    ETH: [],
    SOL: [],
  },
  fx: {
    CNY: 7.0,
    updatedAt: 0,
  },
  source: 'initializing',
  lastUpdatedAt: 0,
};

const sseClients = new Set();
let upstreamWs = null;
let wsConnected = false;
let wsReconnectTimer = null;
let pollTimer = null;
let idleCloseTimer = null;
let candlesLastFetched = 0;
let candlesInFlight = null;

function computeDeltas(item) {
  if (typeof item.price === 'number' && typeof item.open24h === 'number' && item.open24h > 0) {
    item.change24h = item.price - item.open24h;
    item.changePct24h = (item.change24h / item.open24h) * 100;
  }
}

function getSnapshotPayload() {
  return {
    type: 'snapshot',
    source: marketState.source,
    wsLive: wsConnected,
    fx: marketState.fx,
    updatedAt: marketState.lastUpdatedAt || Date.now(),
    assets: ASSETS.map(({ symbol }) => ({
      ...marketState.prices[symbol],
      sparkline: marketState.sparklines[symbol],
    })),
  };
}

function broadcast(payload) {
  if (sseClients.size === 0) return;
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

async function fetchJson(url, timeoutMs = 5500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'solana-ticker/1.0',
        Accept: 'application/json',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFxRate() {
  if (Date.now() - marketState.fx.updatedAt < 30 * 60 * 1000 && marketState.fx.updatedAt > 0) {
    return;
  }
  try {
    const data = await fetchJson('https://open.er-api.com/v6/latest/USD', 5000);
    const cny = Number(data?.rates?.CNY);
    if (Number.isFinite(cny) && cny > 4 && cny < 12) {
      marketState.fx = { CNY: cny, updatedAt: Date.now() };
    }
  } catch {
    // Keep last known fallback FX rate
  }
}

async function fetchKrakenTickers() {
  const data = await fetchJson('https://api.kraken.com/0/public/Ticker?pair=XBTUSD,ETHUSD,SOLUSD', 5500);
  const result = data?.result;
  if (!result) throw new Error('Empty Kraken payload');

  const now = Date.now();
  for (const asset of ASSETS) {
    const t = result[asset.kraken];
    if (!t) continue;
    const item = marketState.prices[asset.symbol];
    const last = Number(t.c?.[0]);
    const open = Number(t.o);
    const high = Number(t.h?.[1] ?? t.h?.[0]);
    const low = Number(t.l?.[1] ?? t.l?.[0]);
    const vol = Number(t.v?.[1] ?? t.v?.[0]);

    if (Number.isFinite(last)) item.price = last;
    if (Number.isFinite(open) && open > 0) item.open24h = open;
    if (Number.isFinite(high)) item.high24h = high;
    if (Number.isFinite(low)) item.low24h = low;
    if (Number.isFinite(vol)) item.volume24h = vol;
    item.updatedAt = now;
    computeDeltas(item);
  }
  marketState.lastUpdatedAt = now;
  if (!wsConnected) marketState.source = 'Kraken';
}

async function fetchCoinbaseStatsFallback() {
  const now = Date.now();
  await Promise.all(
    ASSETS.map(async (asset) => {
      const data = await fetchJson(`https://api.exchange.coinbase.com/products/${asset.coinbase}/stats`, 5500);
      const item = marketState.prices[asset.symbol];
      const last = Number(data?.last);
      const open = Number(data?.open);
      const high = Number(data?.high);
      const low = Number(data?.low);
      const vol = Number(data?.volume);

      if (Number.isFinite(last)) item.price = last;
      if (Number.isFinite(open) && open > 0) item.open24h = open;
      if (Number.isFinite(high)) item.high24h = high;
      if (Number.isFinite(low)) item.low24h = low;
      if (Number.isFinite(vol)) item.volume24h = vol;
      item.updatedAt = now;
      computeDeltas(item);
    })
  );
  marketState.lastUpdatedAt = now;
  if (!wsConnected) marketState.source = 'Coinbase';
}

async function refreshTickers() {
  try {
    await fetchKrakenTickers();
  } catch {
    try {
      await fetchCoinbaseStatsFallback();
    } catch {
      // Retain last cached prices on transient upstream outage
    }
  }
}

async function refreshSparklines(force = false) {
  const stale = Date.now() - candlesLastFetched > 5 * 60 * 1000;
  if (!force && !stale && marketState.sparklines.SOL.length > 0) return;
  if (candlesInFlight) return candlesInFlight;

  candlesInFlight = (async () => {
    try {
      await Promise.all(
        ASSETS.map(async (asset) => {
          // 15-minute candles; take latest 96 points (~24 hours)
          const raw = await fetchJson(
            `https://api.exchange.coinbase.com/products/${asset.coinbase}/candles?granularity=900`,
            6500
          );
          if (!Array.isArray(raw) || raw.length === 0) return;
          const points = raw
            .slice(0, 96)
            .reverse()
            .map((c) => ({ t: Number(c[0]) * 1000, p: Number(c[4]) }))
            .filter((pt) => Number.isFinite(pt.t) && Number.isFinite(pt.p));
          if (points.length > 4) {
            marketState.sparklines[asset.symbol] = points;
          }
        })
      );
      candlesLastFetched = Date.now();
    } catch {
      // Keep previous sparklines if upstream candles fail transiently
    } finally {
      candlesInFlight = null;
    }
  })();

  return candlesInFlight;
}

// Throttle per-symbol WebSocket ticks slightly so clients stay buttery smooth
const lastBroadcastBySymbol = { BTC: 0, ETH: 0, SOL: 0 };

function connectCoinbaseWebSocket() {
  if (typeof WebSocket === 'undefined') return;
  if (upstreamWs && (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    const ws = new WebSocket('wss://ws-feed.exchange.coinbase.com');
    upstreamWs = ws;

    ws.addEventListener('open', () => {
      wsConnected = true;
      marketState.source = 'Coinbase Realtime';
      ws.send(
        JSON.stringify({
          type: 'subscribe',
          product_ids: ASSETS.map((a) => a.coinbase),
          channels: ['ticker'],
        })
      );
      broadcast({ type: 'status', source: marketState.source, wsLive: true });
    });

    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.type !== 'ticker' || !msg.product_id) return;
        const symbol = msg.product_id.split('-')[0];
        const item = marketState.prices[symbol];
        if (!item) return;

        const price = Number(msg.price);
        const open24h = Number(msg.open_24h);
        const high24h = Number(msg.high_24h);
        const low24h = Number(msg.low_24h);
        const volume24h = Number(msg.volume_24h);
        const now = Date.now();

        if (!Number.isFinite(price)) return;
        item.price = price;
        if (Number.isFinite(open24h) && open24h > 0) item.open24h = open24h;
        if (Number.isFinite(high24h)) item.high24h = high24h;
        if (Number.isFinite(low24h)) item.low24h = low24h;
        if (Number.isFinite(volume24h)) item.volume24h = volume24h;
        item.updatedAt = now;
        computeDeltas(item);
        marketState.lastUpdatedAt = now;

        // Keep tail of sparkline aligned with latest live tick
        const series = marketState.sparklines[symbol];
        if (series && series.length > 0) {
          const lastPt = series[series.length - 1];
          if (now - lastPt.t < 15 * 60 * 1000) {
            lastPt.p = price;
          } else {
            series.push({ t: now, p: price });
            if (series.length > 96) series.shift();
          }
        }

        if (now - lastBroadcastBySymbol[symbol] >= 350) {
          lastBroadcastBySymbol[symbol] = now;
          broadcast({
            type: 'tick',
            source: marketState.source,
            wsLive: true,
            updatedAt: now,
            asset: { ...item },
          });
        }
      } catch {
        // Ignore malformed tick frames
      }
    });

    const handleDisconnect = () => {
      if (upstreamWs === ws) upstreamWs = null;
      wsConnected = false;
      if (sseClients.size > 0 && !wsReconnectTimer) {
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null;
          if (sseClients.size > 0) connectCoinbaseWebSocket();
        }, 3000);
      }
    };

    ws.addEventListener('close', handleDisconnect);
    ws.addEventListener('error', handleDisconnect);
  } catch {
    wsConnected = false;
  }
}

function ensureRealtimeFeedActive() {
  if (idleCloseTimer) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }

  connectCoinbaseWebSocket();

  if (!pollTimer) {
    pollTimer = setInterval(async () => {
      if (sseClients.size === 0) return;
      // Keep REST backup fresh whenever WS isn't live, and refresh sparklines/FX periodically
      if (!wsConnected) {
        await refreshTickers();
        broadcast(getSnapshotPayload());
      }
      refreshSparklines(false);
      fetchFxRate();
    }, 3000);
  }
}

function scheduleIdleCleanupIfEmpty() {
  if (sseClients.size > 0) return;
  if (idleCloseTimer) clearTimeout(idleCloseTimer);
  idleCloseTimer = setTimeout(() => {
    if (sseClients.size > 0) return;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    if (upstreamWs) {
      try {
        upstreamWs.close();
      } catch {
        // ignore
      }
      upstreamWs = null;
      wsConnected = false;
    }
  }, 30_000);
}

async function ensureInitialData() {
  const needsPrices = marketState.prices.SOL.price === null || Date.now() - marketState.lastUpdatedAt > 5000;
  const tasks = [fetchFxRate(), refreshSparklines(false)];
  if (needsPrices) tasks.push(refreshTickers());
  await Promise.all(tasks);
}

const server = http.createServer(async (req, res) => {
  if (!req.url) {
    res.writeHead(400);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let pathname = decodeURIComponent(parsedUrl.pathname);

  // Instant JSON snapshot endpoint
  if (pathname === '/api/prices' && req.method === 'GET') {
    await ensureInitialData();
    const payload = JSON.stringify(getSnapshotPayload());
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(payload);
    return;
  }

  // Real-time Server-Sent Events stream
  if (pathname === '/api/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    await ensureInitialData();
    sseClients.add(res);
    ensureRealtimeFeedActive();

    res.write(`data: ${JSON.stringify(getSnapshotPayload())}\n\n`);

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
        scheduleIdleCleanupIfEmpty();
      }
    }, 20_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
      scheduleIdleCleanupIfEmpty();
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  if (pathname === '/') pathname = '/index.html';

  const resolvedPath = path.resolve(PUBLIC_DIR, `.${pathname}`);
  if (!resolvedPath.startsWith(PUBLIC_DIR + path.sep) && resolvedPath !== PUBLIC_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(resolvedPath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': 'public, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    fs.createReadStream(resolvedPath).pipe(res);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Market Pulse server listening at http://localhost:${PORT}`);
  ensureInitialData().catch(() => {});
});
