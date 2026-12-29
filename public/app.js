const SYMBOLS = ['BTC', 'ETH', 'SOL'];

const state = {
  currency: 'USD',
  fxCny: 7.0,
  paused: false,
  source: 'Connecting',
  assets: {
    BTC: null,
    ETH: null,
    SOL: null,
  },
  prevPrice: {
    BTC: null,
    ETH: null,
    SOL: null,
  },
  flashTimers: {},
  eventSource: null,
  reconnectTimer: null,
};

const statusBadgeEl = document.getElementById('connection-status');
const statusLabelEl = document.getElementById('status-label');
const feedSourceEl = document.getElementById('feed-source');
const fxReadoutEl = document.getElementById('fx-readout');
const lastUpdatedEl = document.getElementById('last-updated');
const pauseBtnEl = document.getElementById('pause-toggle');
const currencyBtns = Array.from(document.querySelectorAll('.currency-btn'));

const cards = {};
for (const sym of SYMBOLS) {
  const el = document.querySelector(`.asset-card[data-symbol="${sym}"]`);
  cards[sym] = {
    el,
    price: el.querySelector('[data-field="price"]'),
    change: el.querySelector('[data-field="change"]'),
    pct: el.querySelector('[data-field="pct"]'),
    high: el.querySelector('[data-field="high"]'),
    low: el.querySelector('[data-field="low"]'),
    vol: el.querySelector('[data-field="vol"]'),
    rangeFill: el.querySelector('[data-field="range-fill"]'),
    rangeMarker: el.querySelector('[data-field="range-marker"]'),
    sparkWrap: el.querySelector('[data-spark-wrap]'),
    sparkArea: el.querySelector('.spark-area'),
    sparkLine: el.querySelector('.spark-line'),
    sparkCrosshair: el.querySelector('.spark-crosshair'),
    sparkHoverDot: el.querySelector('.spark-hover-dot'),
    sparkEndDot: el.querySelector('.spark-end-dot'),
    tooltip: el.querySelector('[data-field="tooltip"]'),
    tooltipPrice: el.querySelector('.spark-tooltip__price'),
    tooltipTime: el.querySelector('.spark-tooltip__time'),
    coords: [],
  };
}

function fxFactor() {
  return state.currency === 'CNY' ? state.fxCny : 1;
}

function currencySymbol() {
  return state.currency === 'CNY' ? '¥' : '$';
}

function formatPrice(usdValue, symbol) {
  if (!Number.isFinite(usdValue)) return '—';
  const val = usdValue * fxFactor();
  const decimals = symbol === 'SOL' && val < 1000 ? 2 : 2;
  return `${currencySymbol()}${val.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function formatCompactPrice(usdValue) {
  if (!Number.isFinite(usdValue)) return '—';
  const val = usdValue * fxFactor();
  return `${currencySymbol()}${val.toLocaleString('en-US', {
    minimumFractionDigits: val >= 1000 ? 0 : 2,
    maximumFractionDigits: val >= 1000 ? 1 : 2,
  })}`;
}

function formatVolume(volUnits, priceUsd) {
  if (!Number.isFinite(volUnits) || !Number.isFinite(priceUsd)) return '—';
  const notional = volUnits * priceUsd * fxFactor();
  const prefix = currencySymbol();
  if (notional >= 1e9) return `${prefix}${(notional / 1e9).toFixed(2)}B`;
  if (notional >= 1e6) return `${prefix}${(notional / 1e6).toFixed(1)}M`;
  if (notional >= 1e3) return `${prefix}${(notional / 1e3).toFixed(0)}K`;
  return `${prefix}${notional.toFixed(0)}`;
}

function formatClock(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function setStatus(mode, label) {
  statusBadgeEl.classList.remove('is-live', 'is-paused', 'is-error');
  if (mode === 'live') statusBadgeEl.classList.add('is-live');
  if (mode === 'paused') statusBadgeEl.classList.add('is-paused');
  if (mode === 'error') statusBadgeEl.classList.add('is-error');
  statusLabelEl.textContent = label;
}

function renderSparkline(sym) {
  const card = cards[sym];
  const asset = state.assets[sym];
  const series = asset?.sparkline;
  if (!series || series.length < 2) return;

  const W = 320;
  const H = 84;
  const padTop = 8;
  const padBottom = 8;

  let minP = Infinity;
  let maxP = -Infinity;
  for (const pt of series) {
    if (pt.p < minP) minP = pt.p;
    if (pt.p > maxP) maxP = pt.p;
  }
  const span = maxP - minP || Math.max(minP * 0.001, 1);

  const coords = series.map((pt, i) => {
    const x = (i / (series.length - 1)) * W;
    const normY = (pt.p - minP) / span;
    const y = H - padBottom - normY * (H - padTop - padBottom);
    return { x, y, t: pt.t, p: pt.p };
  });
  card.coords = coords;

  const lineD = coords
    .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(' ');
  const areaD = `${lineD} L${W},${H} L0,${H} Z`;

  card.sparkLine.setAttribute('d', lineD);
  card.sparkArea.setAttribute('d', areaD);

  const last = coords[coords.length - 1];
  card.sparkEndDot.setAttribute('cx', last.x.toFixed(1));
  card.sparkEndDot.setAttribute('cy', last.y.toFixed(1));
  card.sparkEndDot.hidden = false;
}

function renderAsset(sym, flash = false) {
  const card = cards[sym];
  const asset = state.assets[sym];
  if (!card || !asset || !Number.isFinite(asset.price)) return;

  const prev = state.prevPrice[sym];
  card.price.textContent = formatPrice(asset.price, sym);

  // Directional tick flash
  if (flash && Number.isFinite(prev) && asset.price !== prev) {
    const cls = asset.price > prev ? 'tick-up' : 'tick-down';
    card.price.classList.remove('tick-up', 'tick-down');
    void card.price.offsetWidth;
    card.price.classList.add(cls);
    if (state.flashTimers[sym]) clearTimeout(state.flashTimers[sym]);
    state.flashTimers[sym] = setTimeout(() => {
      card.price.classList.remove('tick-up', 'tick-down');
    }, 450);
  }
  state.prevPrice[sym] = asset.price;

  // 24h change & direction styling
  const pct = asset.changePct24h;
  const chg = asset.change24h;
  if (Number.isFinite(pct)) {
    const isUp = pct >= 0;
    card.el.classList.toggle('is-up', isUp);
    card.el.classList.toggle('is-down', !isUp);
    const sign = isUp ? '+' : '';
    card.pct.textContent = `${sign}${pct.toFixed(2)}%`;

    if (Number.isFinite(chg)) {
      const absStr = formatPrice(Math.abs(chg), sym);
      card.change.textContent = `${chg >= 0 ? '+' : '-'}${absStr}`;
    }
  }

  // 24h range position
  if (Number.isFinite(asset.low24h) && Number.isFinite(asset.high24h) && asset.high24h > asset.low24h) {
    const ratio = Math.max(0, Math.min(1, (asset.price - asset.low24h) / (asset.high24h - asset.low24h)));
    const pctStr = `${(ratio * 100).toFixed(1)}%`;
    card.rangeFill.style.width = pctStr;
    card.rangeMarker.style.left = pctStr;
  }

  card.high.textContent = formatCompactPrice(asset.high24h);
  card.low.textContent = formatCompactPrice(asset.low24h);
  card.vol.textContent = formatVolume(asset.volume24h, asset.price);

  renderSparkline(sym);
}

function updateDocumentTitle() {
  const sol = state.assets.SOL?.price;
  const btc = state.assets.BTC?.price;
  const eth = state.assets.ETH?.price;
  if (!Number.isFinite(sol) || !Number.isFinite(btc)) return;

  const prefix = currencySymbol();
  const s = (sol * fxFactor()).toFixed(2);
  const b = Math.round(btc * fxFactor()).toLocaleString('en-US');
  const e = Number.isFinite(eth) ? Math.round(eth * fxFactor()).toLocaleString('en-US') : '';
  document.title = `SOL ${prefix}${s} · BTC ${prefix}${b}${e ? ` · ETH ${prefix}${e}` : ''}`;
}

function renderAll(flash = false) {
  for (const sym of SYMBOLS) {
    renderAsset(sym, flash);
  }
  if (Number.isFinite(state.fxCny)) {
    fxReadoutEl.textContent = `1 USD = ${state.fxCny.toFixed(2)} CNY`;
  }
  updateDocumentTitle();
}

function applyIncomingPayload(payload) {
  if (state.paused) return;

  if (payload.fx?.CNY) {
    state.fxCny = payload.fx.CNY;
  }
  if (payload.source) {
    state.source = payload.source;
    feedSourceEl.textContent = `Feed: ${payload.source}`;
  }
  if (payload.updatedAt) {
    lastUpdatedEl.textContent = `Updated ${formatClock(payload.updatedAt)}`;
  }

  if (payload.type === 'snapshot' && Array.isArray(payload.assets)) {
    for (const item of payload.assets) {
      if (!SYMBOLS.includes(item.symbol)) continue;
      state.assets[item.symbol] = item;
    }
    setStatus('live', payload.wsLive ? 'LIVE' : 'LIVE · SYNC');
    renderAll(false);
  } else if (payload.type === 'tick' && payload.asset) {
    const sym = payload.asset.symbol;
    if (!SYMBOLS.includes(sym)) return;
    const existingSpark = state.assets[sym]?.sparkline || [];
    state.assets[sym] = {
      ...state.assets[sym],
      ...payload.asset,
      sparkline: existingSpark,
    };
    if (existingSpark.length > 0 && Number.isFinite(payload.asset.price)) {
      existingSpark[existingSpark.length - 1].p = payload.asset.price;
    }
    setStatus('live', 'LIVE');
    renderAsset(sym, true);
    updateDocumentTitle();
  } else if (payload.type === 'status') {
    setStatus('live', payload.wsLive ? 'LIVE' : 'LIVE · SYNC');
  }
}

// Interactive sparkline hover scrubbing
for (const sym of SYMBOLS) {
  const card = cards[sym];
  const handleScrub = (clientX) => {
    if (!card.coords.length) return;
    const rect = card.sparkWrap.getBoundingClientRect();
    const relX = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const idx = Math.round(relX * (card.coords.length - 1));
    const pt = card.coords[idx];
    if (!pt) return;

    card.sparkCrosshair.setAttribute('x1', pt.x.toFixed(1));
    card.sparkCrosshair.setAttribute('x2', pt.x.toFixed(1));
    card.sparkCrosshair.hidden = false;

    card.sparkHoverDot.setAttribute('cx', pt.x.toFixed(1));
    card.sparkHoverDot.setAttribute('cy', pt.y.toFixed(1));
    card.sparkHoverDot.hidden = false;

    card.tooltipPrice.textContent = formatPrice(pt.p, sym);
    card.tooltipTime.textContent = new Date(pt.t).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const clampedPct = Math.max(16, Math.min(84, relX * 100));
    card.tooltip.style.left = `${clampedPct}%`;
    card.tooltip.hidden = false;
  };

  const clearScrub = () => {
    card.sparkCrosshair.hidden = true;
    card.sparkHoverDot.hidden = true;
    card.tooltip.hidden = true;
  };

  card.sparkWrap.addEventListener('pointermove', (e) => handleScrub(e.clientX));
  card.sparkWrap.addEventListener('pointerdown', (e) => handleScrub(e.clientX));
  card.sparkWrap.addEventListener('pointerleave', clearScrub);
  card.sparkWrap.addEventListener('pointercancel', clearScrub);
}

// Currency switcher
function setCurrency(curr) {
  if (curr !== 'USD' && curr !== 'CNY') return;
  state.currency = curr;
  for (const btn of currencyBtns) {
    btn.classList.toggle('is-active', btn.dataset.currency === curr);
  }
  renderAll(false);
}

for (const btn of currencyBtns) {
  btn.addEventListener('click', () => setCurrency(btn.dataset.currency));
}

// Pause / Resume live stream updates
function togglePause() {
  state.paused = !state.paused;
  pauseBtnEl.classList.toggle('is-paused', state.paused);
  pauseBtnEl.setAttribute('aria-label', state.paused ? 'Resume live updates' : 'Pause live updates');
  if (state.paused) {
    setStatus('paused', 'PAUSED');
  } else {
    setStatus('live', 'LIVE');
    fetchSnapshot();
  }
}

pauseBtnEl.addEventListener('click', togglePause);

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.key === 'u' || e.key === 'U') {
    setCurrency(state.currency === 'USD' ? 'CNY' : 'USD');
  } else if (e.code === 'Space') {
    e.preventDefault();
    togglePause();
  }
});

// Networking: fast initial JSON snapshot + live SSE stream with resilient reconnect
async function fetchSnapshot() {
  try {
    const res = await fetch('/api/prices', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    applyIncomingPayload(data);
  } catch {
    if (!state.paused) setStatus('error', 'OFFLINE');
  }
}

function connectStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }

  const es = new EventSource('/api/stream');
  state.eventSource = es;

  es.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      applyIncomingPayload(payload);
    } catch {
      // ignore malformed frames
    }
  };

  es.onerror = () => {
    if (!state.paused) setStatus('error', 'RECONNECTING');
    es.close();
    state.eventSource = null;
    if (!state.reconnectTimer) {
      state.reconnectTimer = setTimeout(() => {
        state.reconnectTimer = null;
        fetchSnapshot();
        connectStream();
      }, 3000);
    }
  };
}

// Boot immediately
fetchSnapshot();
connectStream();
