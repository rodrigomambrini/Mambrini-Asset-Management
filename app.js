const STORAGE_KEY = "portfolio-tracker-assets";
const API_BASE = "https://api.coingecko.com/api/v3";

const TYPE_LABELS = { crypto: "Crypto", selic: "Tesouro Selic", equity: "Equities" };
const BRAPI_TOKEN_KEY = "portfolio-tracker-brapi-token";

/** @typedef {{id:string, type:'crypto', name:string, symbol:string, image:string, coingeckoId:string, quantity:number, purchasePrice:number, currentPrice:number|null}} CryptoAsset */
/** @typedef {{id:string, type:'equity', ticker:string, name:string, image:string, quantity:number, purchasePrice:number, currentPrice:number|null, historical:{date:number, close:number}[]|null}} EquityAsset */
/** @typedef {{id:string, type:'selic', name:string, principal:number, purchaseDate:string, selicFactor:number|null, selicFactorAsOf:string|null, selicLastDailyRate:number|null}} SelicAsset */
/** @typedef {CryptoAsset|EquityAsset|SelicAsset} Asset */

/** @type {Asset[]} */
let assets = loadAssets();
let selectedSuggestion = null;
let searchDebounce = null;

const el = {
  form: document.getElementById("assetForm"),
  assetType: document.getElementById("assetType"),
  nameFieldWrap: document.getElementById("nameFieldWrap"),
  assetNameLabel: document.getElementById("assetNameLabel"),
  assetName: document.getElementById("assetName"),
  coingeckoId: document.getElementById("coingeckoId"),
  suggestions: document.getElementById("suggestions"),
  quantityWrap: document.getElementById("quantityWrap"),
  quantity: document.getElementById("quantity"),
  purchasePriceWrap: document.getElementById("purchasePriceWrap"),
  purchasePriceLabel: document.getElementById("purchasePriceLabel"),
  purchasePrice: document.getElementById("purchasePrice"),
  selicAmountWrap: document.getElementById("selicAmountWrap"),
  selicAmount: document.getElementById("selicAmount"),
  selicDateWrap: document.getElementById("selicDateWrap"),
  selicDate: document.getElementById("selicDate"),
  selicHint: document.getElementById("selicHint"),
  equityHint: document.getElementById("equityHint"),
  settingsPanel: document.getElementById("settingsPanel"),
  brapiToken: document.getElementById("brapiToken"),
  saveTokenBtn: document.getElementById("saveTokenBtn"),
  formError: document.getElementById("formError"),
  holdingsBody: document.getElementById("holdingsBody"),
  emptyState: document.getElementById("emptyState"),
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

function loadAssets() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    // migrate legacy "other" type saved by earlier versions of this app
    return parsed.map((a) => (a.type === "other" ? { ...a, type: "equity" } : a));
  } catch {
    return [];
  }
}

function saveAssets() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(assets));
}

function uid() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function getBrapiToken() {
  return localStorage.getItem(BRAPI_TOKEN_KEY) || "";
}

function setBrapiToken(token) {
  if (token) localStorage.setItem(BRAPI_TOKEN_KEY, token);
  else localStorage.removeItem(BRAPI_TOKEN_KEY);
}

el.brapiToken.value = getBrapiToken();
el.settingsPanel.open = !getBrapiToken();

el.saveTokenBtn.addEventListener("click", () => {
  setBrapiToken(el.brapiToken.value.trim());
  el.settingsPanel.open = false;
  refreshMarketData();
});

function formatCurrency(n, currency = "USD") {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  const locale = currency === "BRL" ? "pt-BR" : "en-US";
  return n.toLocaleString(locale, { style: "currency", currency, maximumFractionDigits: Math.abs(n) < 1 ? 6 : 2 });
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

// Used when adding a new equity: validates the ticker and fetches its current quote in one call.
async function fetchSingleEquityQuote(ticker) {
  const data = await brapiFetch(`/quote?symbols=${encodeURIComponent(ticker)}`);
  const result = (data.results || [])[0];
  if (!result || !result.data) throw new Error(`Ticker "${ticker}" not found on B3.`);
  return result.data;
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

function formatPct(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
}

// --- Asset type toggle ---
el.assetType.addEventListener("change", () => {
  const type = el.assetType.value;
  const isCrypto = type === "crypto";
  const isEquity = type === "equity";
  const isSelic = type === "selic";

  el.assetNameLabel.textContent = isCrypto ? "Asset" : isEquity ? "Ticker (B3)" : "Label (optional)";
  el.assetName.required = !isSelic;
  el.assetName.placeholder = isCrypto
    ? "Search e.g. bitcoin, ethereum..."
    : isSelic
    ? "e.g. Tesouro Selic 2029 (optional)"
    : "e.g. ASAI3";

  el.quantityWrap.classList.toggle("hidden", isSelic);
  el.quantity.required = !isSelic;

  el.purchasePriceLabel.textContent = isEquity ? "Purchase Price (BRL)" : "Purchase Price (USD)";
  el.purchasePriceWrap.classList.toggle("hidden", isSelic);
  el.purchasePrice.required = !isSelic;

  el.selicAmountWrap.classList.toggle("hidden", !isSelic);
  el.selicAmount.required = isSelic;
  el.selicDateWrap.classList.toggle("hidden", !isSelic);
  el.selicDate.required = isSelic;
  el.selicHint.classList.toggle("hidden", !isSelic);
  el.equityHint.classList.toggle("hidden", !isEquity);

  if (isSelic && !el.selicDate.value) {
    el.selicDate.value = new Date().toISOString().slice(0, 10);
  }

  el.coingeckoId.value = "";
  selectedSuggestion = null;
  el.suggestions.classList.add("hidden");
});

// --- Coin search suggestions ---
el.assetName.addEventListener("input", () => {
  el.coingeckoId.value = "";
  selectedSuggestion = null;
  if (el.assetType.value !== "crypto") return;

  const query = el.assetName.value.trim();
  clearTimeout(searchDebounce);
  if (query.length < 2) {
    el.suggestions.classList.add("hidden");
    el.suggestions.innerHTML = "";
    return;
  }
  searchDebounce = setTimeout(() => searchCoins(query), 350);
});

document.addEventListener("click", (e) => {
  if (!el.suggestions.contains(e.target) && e.target !== el.assetName) {
    el.suggestions.classList.add("hidden");
  }
});

async function searchCoins(query) {
  try {
    const res = await fetch(`${API_BASE}/search?query=${encodeURIComponent(query)}`);
    if (!res.ok) throw new Error("search failed");
    const data = await res.json();
    renderSuggestions((data.coins || []).slice(0, 8));
  } catch (err) {
    el.suggestions.innerHTML = `<div class="suggestion-item muted">Search unavailable — try again</div>`;
    el.suggestions.classList.remove("hidden");
  }
}

function renderSuggestions(coins) {
  if (!coins.length) {
    el.suggestions.innerHTML = `<div class="suggestion-item muted">No matches</div>`;
    el.suggestions.classList.remove("hidden");
    return;
  }
  el.suggestions.innerHTML = coins
    .map(
      (c) => `
      <div class="suggestion-item" data-id="${c.id}" data-name="${escapeHtml(c.name)}" data-symbol="${escapeHtml(c.symbol)}" data-image="${c.thumb || ""}">
        ${c.thumb ? `<img src="${c.thumb}" alt="" />` : ""}
        <span>${escapeHtml(c.name)}</span>
        <span class="suggestion-symbol">${escapeHtml(c.symbol)}</span>
      </div>`
    )
    .join("");
  el.suggestions.classList.remove("hidden");

  el.suggestions.querySelectorAll(".suggestion-item[data-id]").forEach((item) => {
    item.addEventListener("click", () => {
      selectedSuggestion = {
        id: item.dataset.id,
        name: item.dataset.name,
        symbol: item.dataset.symbol,
        image: item.dataset.image,
      };
      el.assetName.value = `${item.dataset.name} (${item.dataset.symbol.toUpperCase()})`;
      el.coingeckoId.value = item.dataset.id;
      el.suggestions.classList.add("hidden");
    });
  });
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

// --- Add asset ---
el.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  el.formError.classList.add("hidden");

  const type = el.assetType.value;

  if (type === "crypto") {
    const quantity = parseFloat(el.quantity.value);
    const purchasePrice = parseFloat(el.purchasePrice.value);

    if (!Number.isFinite(quantity) || quantity <= 0) {
      return showFormError("Enter a valid quantity greater than 0.");
    }
    if (!Number.isFinite(purchasePrice) || purchasePrice < 0) {
      return showFormError("Enter a valid purchase price.");
    }
    if (!selectedSuggestion || !el.coingeckoId.value) {
      return showFormError("Pick a coin from the suggestions list.");
    }

    const asset = {
      id: uid(),
      type: "crypto",
      name: selectedSuggestion.name,
      symbol: selectedSuggestion.symbol,
      image: selectedSuggestion.image,
      coingeckoId: selectedSuggestion.id,
      quantity,
      purchasePrice,
      currentPrice: null,
    };
    assets.push(asset);
    saveAssets();
    resetForm();
    render();
    await refreshMarketData();
  } else if (type === "equity") {
    const quantity = parseFloat(el.quantity.value);
    const purchasePrice = parseFloat(el.purchasePrice.value);
    const ticker = el.assetName.value.trim().toUpperCase();

    if (!Number.isFinite(quantity) || quantity <= 0) {
      return showFormError("Enter a valid quantity greater than 0.");
    }
    if (!Number.isFinite(purchasePrice) || purchasePrice < 0) {
      return showFormError("Enter a valid purchase price.");
    }
    if (!ticker) return showFormError("Enter a B3 ticker, e.g. ASAI3.");

    let quote;
    try {
      quote = await fetchSingleEquityQuote(ticker);
    } catch (err) {
      return showFormError(err.message);
    }

    const asset = {
      id: uid(),
      type: "equity",
      ticker,
      name: quote.longName || quote.shortName || ticker,
      image: quote.logourl || "",
      quantity,
      purchasePrice,
      currentPrice: quote.regularMarketPrice,
      historical: null,
    };
    assets.push(asset);
    saveAssets();
    resetForm();
    render();
    await refreshMarketData();
  } else {
    // Tesouro Selic
    const amount = parseFloat(el.selicAmount.value);
    const dateStr = el.selicDate.value;
    const name = el.assetName.value.trim() || "Tesouro Selic";

    if (!Number.isFinite(amount) || amount <= 0) {
      return showFormError("Enter a valid amount invested.");
    }
    if (!dateStr) {
      return showFormError("Enter the purchase date.");
    }
    if (new Date(`${dateStr}T00:00:00`) > new Date()) {
      return showFormError("Purchase date can't be in the future.");
    }

    const asset = {
      id: uid(),
      type: "selic",
      name,
      principal: amount,
      purchaseDate: dateStr,
      selicFactor: null,
      selicFactorAsOf: null,
      selicLastDailyRate: null,
    };
    assets.push(asset);
    saveAssets();
    resetForm();
    render();
    await refreshMarketData();
  }
});

function showFormError(msg) {
  el.formError.textContent = msg;
  el.formError.classList.remove("hidden");
}

function resetForm() {
  el.form.reset();
  el.assetType.dispatchEvent(new Event("change"));
  el.coingeckoId.value = "";
  selectedSuggestion = null;
}

// --- Delete asset ---
el.holdingsBody.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-delete]");
  if (!btn) return;
  assets = assets.filter((a) => a.id !== btn.dataset.delete);
  saveAssets();
  render();
});

// --- Fetch live crypto prices ---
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

// --- Fetch historical Selic rates and compound them into a return factor ---
async function fetchSelicRatesForAllAssets() {
  const selicAssets = assets.filter((a) => a.type === "selic");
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

async function refreshMarketData() {
  const hasCrypto = assets.some((a) => a.type === "crypto");
  const hasSelic = assets.some((a) => a.type === "selic");
  const hasEquity = assets.some((a) => a.type === "equity" && a.ticker);
  if (!hasCrypto && !hasSelic && !hasEquity) {
    render();
    return;
  }

  el.refreshBtn.disabled = true;
  el.refreshBtn.textContent = "Refreshing…";

  const results = await Promise.allSettled([fetchCryptoPrices(), fetchSelicRatesForAllAssets(), fetchEquityMarketData()]);
  const errors = results.filter((r) => r.status === "rejected").map((r) => r.reason?.message || "Update failed.");

  saveAssets();
  el.lastUpdated.textContent = errors.length ? errors.join(" ") : `Updated ${new Date().toLocaleTimeString()}`;

  el.refreshBtn.disabled = false;
  el.refreshBtn.textContent = "Refresh Data";
  render();
}

el.refreshBtn.addEventListener("click", refreshMarketData);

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
      <td><button class="btn-icon" data-delete="${a.id}" type="button">Remove</button></td>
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
if (assets.some((a) => a.type === "crypto" || a.type === "selic" || a.type === "equity")) {
  refreshMarketData();
}
