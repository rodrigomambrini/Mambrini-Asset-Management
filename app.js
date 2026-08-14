const API_BASE = "https://api.coingecko.com/api/v3";

const TYPE_LABELS = { crypto: "Crypto", selic: "Tesouro Selic", equity: "Equities" };
const TYPE_MAP = {
  crypto: "crypto",
  selic: "selic",
  equity: "equity",
  equities: "equity",
  stock: "equity",
  stocks: "equity",
};

const BRAPI_TOKEN_KEY = "portfolio-tracker-brapi-token";
const SHEETS_CONFIG_KEY = "portfolio-tracker-sheets-config";
const DEFAULT_SHEET_RANGE = "Sheet1!A2:E";

/** @typedef {{id:string, type:'crypto', name:string, symbol:string, image:string, coingeckoId:string, quantity:number, purchasePrice:number, currentPrice:number|null}} CryptoAsset */
/** @typedef {{id:string, type:'equity', ticker:string, name:string, image:string, quantity:number, purchasePrice:number, currentPrice:number|null, historical:{date:number, close:number}[]|null}} EquityAsset */
/** @typedef {{id:string, type:'selic', name:string, principal:number, purchaseDate:string, selicFactor:number|null, selicFactorAsOf:string|null, selicLastDailyRate:number|null}} SelicAsset */
/** @typedef {CryptoAsset|EquityAsset|SelicAsset} Asset */

/** @type {Asset[]} */
let assets = [];

// Caches a Sheet asset name -> resolved CoinGecko coin for the life of the page,
// so re-fetching the sheet doesn't re-search CoinGecko for names we already matched.
const coingeckoIdCache = new Map();

const el = {
  sheetId: document.getElementById("sheetId"),
  sheetRange: document.getElementById("sheetRange"),
  sheetApiKey: document.getElementById("sheetApiKey"),
  saveSheetBtn: document.getElementById("saveSheetBtn"),
  sheetsSettingsPanel: document.getElementById("sheetsSettingsPanel"),
  brapiToken: document.getElementById("brapiToken"),
  saveTokenBtn: document.getElementById("saveTokenBtn"),
  holdingsBody: document.getElementById("holdingsBody"),
  emptyState: document.getElementById("emptyState"),
  sheetError: document.getElementById("sheetError"),
  refreshBtn: document.getElementById("refreshBtn"),
  lastUpdated: document.getElementById("lastUpdated"),
  totalValue: document.getElementById("totalValue"),
  totalCost: document.getElementById("totalCost"),
  totalGain: document.getElementById("totalGain"),
  totalGainPct: document.getElementById("totalGainPct"),
  summaryBRL: document.getElementById("summaryBRL"),
  totalValueBRL: document.getElementById("totalValueBRL"),
  totalCostBRL: document.getElementById("totalCostBRL"),
  totalGainBRL: document.getElementById("totalGainBRL"),
  totalGainPctBRL: document.getElementById("totalGainPctBRL"),
};

function getBrapiToken() {
  return localStorage.getItem(BRAPI_TOKEN_KEY) || "";
}

function setBrapiToken(token) {
  if (token) localStorage.setItem(BRAPI_TOKEN_KEY, token);
  else localStorage.removeItem(BRAPI_TOKEN_KEY);
}

function getSheetsConfig() {
  try {
    return JSON.parse(localStorage.getItem(SHEETS_CONFIG_KEY)) || {};
  } catch {
    return {};
  }
}

function setSheetsConfig(cfg) {
  localStorage.setItem(SHEETS_CONFIG_KEY, JSON.stringify(cfg));
}

function extractSpreadsheetId(input) {
  const trimmed = input.trim();
  const match = trimmed.match(/\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : trimmed;
}

el.brapiToken.value = getBrapiToken();

const sheetsCfg = getSheetsConfig();
el.sheetId.value = sheetsCfg.spreadsheetId || "";
el.sheetRange.value = sheetsCfg.range || "";
el.sheetApiKey.value = sheetsCfg.apiKey || "";
el.sheetsSettingsPanel.open = !sheetsCfg.spreadsheetId || !sheetsCfg.apiKey;

el.saveTokenBtn.addEventListener("click", () => {
  setBrapiToken(el.brapiToken.value.trim());
  refreshAll();
});

el.saveSheetBtn.addEventListener("click", () => {
  const cfg = {
    spreadsheetId: extractSpreadsheetId(el.sheetId.value),
    range: el.sheetRange.value.trim() || DEFAULT_SHEET_RANGE,
    apiKey: el.sheetApiKey.value.trim(),
  };
  setSheetsConfig(cfg);
  el.sheetsSettingsPanel.open = false;
  refreshAll();
});

function formatCurrency(n, currency = "USD") {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  const locale = currency === "BRL" ? "pt-BR" : "en-US";
  return n.toLocaleString(locale, { style: "currency", currency, maximumFractionDigits: Math.abs(n) < 1 ? 6 : 2 });
}

function formatPct(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
}

function escapeHtml(str) {
  return (str ?? "")
    .toString()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Accepts an already-ISO date as-is; a Google Sheets date serial (days since
// 1899-12-30, returned when UNFORMATTED_VALUE hits an auto-detected date cell);
// or falls back to the browser's date parser for other formats.
function normalizeDate(raw) {
  if (raw === null || raw === undefined || raw === "") return "";
  if (typeof raw === "number") {
    const d = new Date(Math.round((raw - 25569) * 86400 * 1000));
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
  }
  const trimmed = raw.toString().trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const d = new Date(trimmed);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return "";
}

const BCB_SGS_BASE = "https://api.bcb.gov.br/dados/serie/bcdata.sgs";
const BCB_SELIC_DAILY_SERIES = 11; // "Taxa de juros - Selic", % ao dia útil

function toBcbDate(isoDate) {
  const [y, m, d] = isoDate.split("-");
  return `${d}/${m}/${y}`;
}

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function addYearsIso(iso, years) {
  const d = new Date(`${iso}T00:00:00`);
  d.setFullYear(d.getFullYear() + years);
  return d.toISOString().slice(0, 10);
}

// BCB's daily-series endpoint rejects queries spanning more than 10 years, so long
// holding periods are split into consecutive <=10-year windows and fetched in turn.
function buildDateChunks(startIso, endIso, maxYears = 10) {
  const chunks = [];
  let chunkStart = startIso;
  while (chunkStart <= endIso) {
    let chunkEnd = addDaysIso(addYearsIso(chunkStart, maxYears), -1);
    if (chunkEnd > endIso) chunkEnd = endIso;
    chunks.push([chunkStart, chunkEnd]);
    chunkStart = addDaysIso(chunkEnd, 1);
  }
  return chunks;
}

async function fetchSelicDailyRates(startIso, endIso) {
  const chunks = buildDateChunks(startIso, endIso);
  const allEntries = [];
  for (const [chunkStart, chunkEnd] of chunks) {
    const url = `${BCB_SGS_BASE}.${BCB_SELIC_DAILY_SERIES}/dados?formato=json&dataInicial=${toBcbDate(chunkStart)}&dataFinal=${toBcbDate(chunkEnd)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error("Failed to fetch Selic rates from Banco Central.");
    const data = await res.json();
    allEntries.push(...data);
  }
  return allEntries;
}

// The daily Selic series only publishes business days; compounding just those
// entries already matches how Tesouro Selic accrues (no extra return over weekends/holidays).
function computeSelicFactor(entries) {
  return entries.reduce((factor, e) => factor * (1 + parseFloat(e.valor) / 100), 1);
}

function selicCurrentValue(asset) {
  if (asset.selicFactor == null) return null;
  return asset.principal * asset.selicFactor;
}

const BRAPI_BASE = "https://brapi.dev/api/v2/stocks";

async function brapiFetch(path) {
  const token = getBrapiToken();
  if (!token) throw new Error("Add your brapi.dev API token in Settings to fetch B3 prices.");
  const res = await fetch(`${BRAPI_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.message || "Failed to reach brapi.dev.");
  }
  return data;
}

// Refreshes current price + 30-day history for every equity holding in one batched call per endpoint.
async function fetchEquityMarketData() {
  const equities = assets.filter((a) => a.type === "equity" && a.ticker);
  if (!equities.length) return;

  const tickers = [...new Set(equities.map((a) => a.ticker))];
  const symbolsParam = encodeURIComponent(tickers.join(","));

  const [quoteData, histData] = await Promise.all([
    brapiFetch(`/quote?symbols=${symbolsParam}`),
    brapiFetch(`/historical?symbols=${symbolsParam}&range=1mo&interval=1d&sortOrder=asc`),
  ]);

  const quoteBySymbol = new Map((quoteData.results || []).map((r) => [r.requestedSymbol, r.data]));
  const histBySymbol = new Map(
    (histData.results || []).map((r) => [r.requestedSymbol, r.data?.historicalDataPrice || []])
  );

  equities.forEach((a) => {
    const q = quoteBySymbol.get(a.ticker);
    if (q) {
      a.currentPrice = q.regularMarketPrice;
      a.name = q.longName || q.shortName || a.name;
      a.image = q.logourl || a.image;
    }
    const hist = histBySymbol.get(a.ticker);
    if (hist && hist.length) {
      a.historical = hist.map((p) => ({ date: p.date, close: p.close }));
    }
  });
}

// Compact inline trend indicator — a 2px line (per dataviz mark spec), status-colored,
// with the signed % change as the accompanying text label rather than color-only.
function buildTrendCell(asset) {
  const points = asset.historical;
  if (!points || points.length < 2) return "—";

  const closes = points.map((p) => p.close);
  const first = closes[0];
  const last = closes[closes.length - 1];
  const changePct = first ? ((last - first) / first) * 100 : 0;
  const isPositive = changePct >= 0;

  const w = 64;
  const h = 22;
  const pad = 2;
  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const range = max - min || 1;
  const stepX = (w - pad * 2) / (closes.length - 1);
  const svgPoints = closes
    .map((c, i) => {
      const x = pad + i * stepX;
      const y = pad + (h - pad * 2) * (1 - (c - min) / range);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const color = isPositive ? "var(--green)" : "var(--red)";

  return `
    <span class="trend-cell">
      <svg class="sparkline" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">
        <polyline points="${svgPoints}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
      </svg>
      <span class="${isPositive ? "positive" : "negative"}">${formatPct(changePct)}</span>
    </span>
  `;
}

// --- Google Sheets ---

async function fetchSheetRows(cfg) {
  const range = cfg.range || DEFAULT_SHEET_RANGE;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(cfg.spreadsheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE&key=${encodeURIComponent(cfg.apiKey)}`;
  const res = await fetch(url);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.message || "Failed to read the Google Sheet. Check the sheet ID, range, sharing, and API key.");
  }
  return data.values || [];
}

function parseSheetRows(rows) {
  const parsed = [];
  const skipped = [];
  rows.forEach((row, i) => {
    const [rawName, rawType, rawQty, rawPrice, rawDate] = row;
    if (!rawName || !rawType) return;

    const type = TYPE_MAP[rawType.toString().trim().toLowerCase()];
    const quantity = parseFloat(rawQty);
    const purchasePrice = parseFloat(rawPrice);

    if (!type) {
      skipped.push(`Row ${i + 2}: unknown Type "${rawType}".`);
      return;
    }
    if (!Number.isFinite(quantity) || !Number.isFinite(purchasePrice)) {
      skipped.push(`Row ${i + 2}: invalid Quantity or Purchase Price.`);
      return;
    }

    parsed.push({
      type,
      rawName: rawName.toString().trim(),
      quantity,
      purchasePrice,
      purchaseDate: normalizeDate(rawDate),
    });
  });
  return { parsed, skipped };
}

// Matches a free-text asset name from the sheet to a CoinGecko coin id via search,
// preferring an exact name/symbol match over CoinGecko's top result.
async function resolveCoingeckoCoin(name) {
  const key = name.toLowerCase();
  if (coingeckoIdCache.has(key)) return coingeckoIdCache.get(key);

  const res = await fetch(`${API_BASE}/search?query=${encodeURIComponent(name)}`);
  if (!res.ok) throw new Error(`CoinGecko search failed for "${name}".`);
  const data = await res.json();
  const coins = data.coins || [];
  const exact = coins.find((c) => c.name.toLowerCase() === key || c.symbol.toLowerCase() === key);
  const match = exact || coins[0] || null;

  const result = match ? { id: match.id, name: match.name, symbol: match.symbol, image: match.thumb } : null;
  coingeckoIdCache.set(key, result);
  return result;
}

async function fetchCryptoPrices() {
  const ids = [...new Set(assets.filter((a) => a.type === "crypto").map((a) => a.coingeckoId))];
  if (!ids.length) return;
  const res = await fetch(`${API_BASE}/simple/price?ids=${encodeURIComponent(ids.join(","))}&vs_currencies=usd`);
  if (!res.ok) {
    if (res.status === 429) throw new Error("Rate limited by CoinGecko.");
    throw new Error("Failed to fetch crypto prices.");
  }
  const prices = await res.json();
  assets.forEach((a) => {
    if (a.type === "crypto" && prices[a.coingeckoId]) {
      a.currentPrice = prices[a.coingeckoId].usd;
    }
  });
}

async function fetchSelicRatesForAllAssets() {
  const selicAssets = assets.filter((a) => a.type === "selic" && a.purchaseDate);
  if (!selicAssets.length) return;

  const todayIso = new Date().toISOString().slice(0, 10);
  const byPurchaseDate = new Map();
  selicAssets.forEach((a) => {
    if (!byPurchaseDate.has(a.purchaseDate)) byPurchaseDate.set(a.purchaseDate, []);
    byPurchaseDate.get(a.purchaseDate).push(a);
  });

  for (const [purchaseDate, group] of byPurchaseDate) {
    if (purchaseDate > todayIso) continue;
    const entries = await fetchSelicDailyRates(purchaseDate, todayIso);
    const factor = computeSelicFactor(entries);
    const lastDailyRate = entries.length ? parseFloat(entries[entries.length - 1].valor) : null;
    group.forEach((a) => {
      a.selicFactor = factor;
      a.selicFactorAsOf = todayIso;
      a.selicLastDailyRate = lastDailyRate;
    });
  }
}

// Turns parsed sheet rows into typed Asset objects, resolving CoinGecko ids for crypto rows.
async function buildAssetsFromRows(parsedRows) {
  const built = [];
  const errors = [];

  for (const r of parsedRows) {
    if (r.type === "crypto") {
      let coin;
      try {
        coin = await resolveCoingeckoCoin(r.rawName);
      } catch (err) {
        errors.push(err.message);
        continue;
      }
      if (!coin) {
        errors.push(`No CoinGecko match found for "${r.rawName}".`);
        continue;
      }
      built.push({
        type: "crypto",
        name: coin.name,
        symbol: coin.symbol,
        image: coin.image,
        coingeckoId: coin.id,
        quantity: r.quantity,
        purchasePrice: r.purchasePrice,
        currentPrice: null,
      });
    } else if (r.type === "equity") {
      built.push({
        type: "equity",
        ticker: r.rawName.toUpperCase(),
        name: r.rawName,
        image: "",
        quantity: r.quantity,
        purchasePrice: r.purchasePrice,
        currentPrice: null,
        historical: null,
      });
    } else {
      if (!r.purchaseDate) {
        errors.push(`"${r.rawName}" is missing a valid Purchase Date.`);
        continue;
      }
      built.push({
        type: "selic",
        name: r.rawName,
        principal: r.quantity * r.purchasePrice,
        purchaseDate: r.purchaseDate,
        selicFactor: null,
        selicFactorAsOf: null,
        selicLastDailyRate: null,
      });
    }
  }

  return { built, errors };
}

async function refreshAll() {
  const cfg = getSheetsConfig();
  el.sheetError.classList.add("hidden");

  if (!cfg.spreadsheetId || !cfg.apiKey) {
    assets = [];
    render();
    el.lastUpdated.textContent = "Add your Google Sheet ID and API key in Settings to load your portfolio.";
    return;
  }

  el.refreshBtn.disabled = true;
  el.refreshBtn.textContent = "Refreshing…";

  const errors = [];

  try {
    const rows = await fetchSheetRows(cfg);
    const { parsed, skipped } = parseSheetRows(rows);
    errors.push(...skipped);

    const { built, errors: buildErrors } = await buildAssetsFromRows(parsed);
    errors.push(...buildErrors);
    assets = built;

    const results = await Promise.allSettled([fetchCryptoPrices(), fetchSelicRatesForAllAssets(), fetchEquityMarketData()]);
    errors.push(...results.filter((r) => r.status === "rejected").map((r) => r.reason?.message || "Update failed."));
  } catch (err) {
    errors.unshift(err.message || "Failed to load the Google Sheet.");
    assets = [];
  }

  if (errors.length) {
    el.sheetError.textContent = errors.join(" ");
    el.sheetError.classList.remove("hidden");
  }
  el.lastUpdated.textContent = `Updated ${new Date().toLocaleTimeString()}`;

  el.refreshBtn.disabled = false;
  el.refreshBtn.textContent = "Refresh Data";
  render();
}

el.refreshBtn.addEventListener("click", refreshAll);

// --- Render ---
function render() {
  el.holdingsBody.innerHTML = "";
  el.emptyState.classList.toggle("hidden", assets.length > 0);

  const totalsUSD = { value: 0, cost: 0 };
  const totalsBRL = { value: 0, cost: 0 };
  let hasBRL = false;

  assets.forEach((a) => {
    let cost, value, currency, quantityDisplay, purchaseDisplay, currentDisplay;
    let trendDisplay = "—";
    let symbol = "";

    if (a.type === "selic") {
      currency = "BRL";
      cost = a.principal;
      value = selicCurrentValue(a);
      quantityDisplay =
        a.selicLastDailyRate != null
          ? `${((Math.pow(1 + a.selicLastDailyRate / 100, 252) - 1) * 100).toFixed(2)}% p.a.`
          : "Pending…";
      purchaseDisplay = formatCurrency(a.principal, "BRL");
      currentDisplay = "—";
    } else if (a.type === "equity") {
      currency = "BRL";
      symbol = a.ticker || "";
      cost = a.purchasePrice * a.quantity;
      value = a.currentPrice !== null ? a.currentPrice * a.quantity : null;
      quantityDisplay = a.quantity;
      purchaseDisplay = formatCurrency(a.purchasePrice, "BRL");
      currentDisplay = formatCurrency(a.currentPrice, "BRL");
      trendDisplay = buildTrendCell(a);
    } else {
      currency = "USD";
      symbol = a.symbol || "";
      cost = a.purchasePrice * a.quantity;
      value = a.currentPrice !== null ? a.currentPrice * a.quantity : null;
      quantityDisplay = a.quantity;
      purchaseDisplay = formatCurrency(a.purchasePrice, "USD");
      currentDisplay = formatCurrency(a.currentPrice, "USD");
    }

    if (currency === "BRL") hasBRL = true;

    const gain = value !== null ? value - cost : null;
    const gainPct = value !== null && cost > 0 ? (gain / cost) * 100 : null;

    const totals = currency === "BRL" ? totalsBRL : totalsUSD;
    totals.cost += cost;
    if (value !== null) totals.value += value;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>
        <div class="asset-name-cell">
          <span>${a.image ? `<img src="${a.image}" alt="" style="width:16px;height:16px;border-radius:50%;vertical-align:-3px;margin-right:6px;">` : ""}${escapeHtml(a.name)}</span>
          ${symbol ? `<span class="asset-symbol">${escapeHtml(symbol)}</span>` : ""}
        </div>
      </td>
      <td><span class="type-badge">${TYPE_LABELS[a.type] || a.type}</span></td>
      <td class="num">${quantityDisplay}</td>
      <td class="num">${purchaseDisplay}</td>
      <td class="num">${currentDisplay}</td>
      <td class="num">${trendDisplay}</td>
      <td class="num">${formatCurrency(value, currency)}</td>
      <td class="num ${gain !== null ? (gain >= 0 ? "positive" : "negative") : ""}">${gain !== null ? formatCurrency(gain, currency) : "—"}</td>
      <td class="num ${gainPct !== null ? (gainPct >= 0 ? "positive" : "negative") : ""}">${formatPct(gainPct)}</td>
    `;
    el.holdingsBody.appendChild(tr);
  });

  const totalGain = totalsUSD.value - totalsUSD.cost;
  const totalGainPct = totalsUSD.cost > 0 ? (totalGain / totalsUSD.cost) * 100 : 0;

  el.totalValue.textContent = formatCurrency(totalsUSD.value, "USD");
  el.totalCost.textContent = formatCurrency(totalsUSD.cost, "USD");
  el.totalGain.textContent = formatCurrency(totalGain, "USD");
  el.totalGain.className = `summary-value ${totalGain >= 0 ? "positive" : "negative"}`;
  el.totalGainPct.textContent = formatPct(totalGainPct);
  el.totalGainPct.className = `summary-sub ${totalGainPct >= 0 ? "positive" : "negative"}`;

  el.summaryBRL.classList.toggle("hidden", !hasBRL);
  if (hasBRL) {
    const totalGainBRL = totalsBRL.value - totalsBRL.cost;
    const totalGainPctBRL = totalsBRL.cost > 0 ? (totalGainBRL / totalsBRL.cost) * 100 : 0;

    el.totalValueBRL.textContent = formatCurrency(totalsBRL.value, "BRL");
    el.totalCostBRL.textContent = formatCurrency(totalsBRL.cost, "BRL");
    el.totalGainBRL.textContent = formatCurrency(totalGainBRL, "BRL");
    el.totalGainBRL.className = `summary-value ${totalGainBRL >= 0 ? "positive" : "negative"}`;
    el.totalGainPctBRL.textContent = formatPct(totalGainPctBRL);
    el.totalGainPctBRL.className = `summary-sub ${totalGainPctBRL >= 0 ? "positive" : "negative"}`;
  }
}

// --- Init ---
render();
refreshAll();
