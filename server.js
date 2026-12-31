'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const HOST = '127.0.0.1';
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'listings.json');
const MARKET_FILE = path.join(DATA_DIR, 'market.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const SOURCE_BASE = 'https://www.bankeauctions.com';
const PAGE_SIZE = 10; // upstream caps page size at 10
const DAY = 86400000;

const STATES = [
  { code: 'MH', name: 'Maharashtra', sourceId: 15 },
  { code: 'MP', name: 'Madhya Pradesh', sourceId: 14 },
];

// Corridor watchlist (see prior research). Tier A = main corridor districts.
const CORRIDORS = {
  MH: {
    A: ['Nagpur', 'Wardha', 'Yavatmal', 'Nanded', 'Nashik', 'Thane', 'Palghar', 'Pune'],
    B: ['Satara', 'Kolhapur', 'Raigad', 'Amravati', 'Chandrapur', 'Gadchiroli', 'Ahmednagar', 'Jalna', 'Buldhana', 'Mumbai'],
  },
  MP: {
    A: ['Sheopur', 'Morena', 'Bhind', 'Bhopal', 'Indore', 'Sehore', 'Dewas', 'Jabalpur'],
    B: ['Ujjain', 'Dhar', 'Gwalior', 'Raisen', 'Hoshangabad', 'Narsinghpur', 'Katni', 'Sagar', 'Vidisha', 'Rajgarh'],
  },
};

const LAND_CATEGORIES = new Set(['Agricultural land', 'Agriculture', 'Land', 'Residential Plot', 'Commercial land', 'Commercial Vacant Land', 'Industrial Land', 'Plot', 'Vacant Land', 'Conditional Non Agricultural Land', 'Commercial  Residential Plot']);
const ROAD_WORDS = /(national highway|state highway|highway|expressway|bypass|by pass|ring road|nh[-\s]?\d|sh[-\s]?\d|main road)|(\bnh\b)|(\bsh\b)/i;
const SURVEY_WORDS = /(survey no|sy\.?\s*no|gat no|khasra|khatauni|plot no|s\.?\s*no)/i;

// MagicBricks plot rate cities (reputable property portal; plot asking rates by locality).
const MB_CITIES = [
  { state: 'MH', name: 'Pune' },
  { state: 'MH', name: 'Mumbai' },
  { state: 'MH', name: 'Nagpur' },
  { state: 'MH', name: 'Nashik' },
  { state: 'MH', name: 'Thane' },
  { state: 'MP', name: 'Indore' },
  { state: 'MP', name: 'Bhopal' },
  { state: 'MP', name: 'Jabalpur' },
  { state: 'MP', name: 'Gwalior' },
];

// Gmore farm land asking prices per district (public land marketplace).
const GMORE_STATES = [
  { state: 'MH', slug: 'maharashtra', name: 'Maharashtra' },
  { state: 'MP', slug: 'madhya-pradesh', name: 'Madhya Pradesh' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normaliseTitle(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function parseDate(str) {
  const t = Date.parse(str);
  return Number.isNaN(t) ? null : new Date(t);
}

function districtTier(state, city) {
  if (!city) return { tier: 0, points: 0, label: 'Unknown district' };
  const c = city.trim().toLowerCase();
  const cfg = CORRIDORS[state];
  if (cfg.A.some((d) => d.toLowerCase() === c)) return { tier: 'A', points: 30, label: 'Main corridor district' };
  if (cfg.B.some((d) => d.toLowerCase() === c)) return { tier: 'B', points: 20, label: 'Secondary corridor district' };
  return { tier: 0, points: 8, label: 'Outside watchlist' };
}

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

function isLand(category) {
  return LAND_CATEGORIES.has(category);
}

function scoreDeal(item, stateMedian) {
  const points = {};
  const why = [];

  const d = districtTier(item.state, item.city);
  points.corridor = d.points;
  if (d.points >= 30) why.push(`In ${item.city}, a main corridor district`);
  else if (d.points >= 20) why.push(`In ${item.city}, a secondary corridor district`);
  else why.push(`${item.city || 'Unknown district'} is outside the corridor watchlist`);

  points.road = ROAD_WORDS.test(item.title) ? 15 : 0;
  if (points.road) why.push('Notice mentions a highway, bypass or main road');

  points.survey = SURVEY_WORDS.test(item.title) ? 5 : 0;
  if (points.survey) why.push('Notice gives a survey, gat or khasra number');

  points.land = isLand(item.category) ? 15 : 0;
  if (points.land) why.push(`Land-type asset (${item.category})`);

  let pricePts = 0;
  let priceNote = '';
  if (stateMedian && item.reservePrice > 0) {
    const ratio = item.reservePrice / stateMedian;
    if (ratio <= 0.6) { pricePts = 20; priceNote = 'Reserve price is well below the state median for land listings'; }
    else if (ratio <= 1.2) { pricePts = 14; priceNote = 'Reserve price is near the state median for land listings'; }
    else if (ratio <= 2.5) { pricePts = 8; priceNote = 'Reserve price is above the state median'; }
    else { pricePts = 2; priceNote = 'Reserve price is far above the state median'; }
  } else {
    pricePts = 8;
    priceNote = 'Price comparison not available';
  }
  points.price = pricePts;
  why.push(priceNote);

  const dt = parseDate(item.auctionDate);
  const today = new Date();
  points.timing = dt && dt >= new Date(today.getFullYear(), today.getMonth(), today.getDate()) ? 10 : 0;
  if (points.timing) why.push(`Auction is upcoming (${item.auctionDate})`);

  const score = Math.min(100, Object.values(points).reduce((a, b) => a + b, 0));
  let grade = 'Low';
  if (score >= 80) grade = 'Strong watch';
  else if (score >= 60) grade = 'Worth review';
  else if (score >= 45) grade = 'Low priority';

  return { score, grade, points, why };
}

function dedupeKey(it) {
  return `${it.state}|${it.city}|${it.reservePrice}|${it.auctionDate}|${it.title.slice(0, 60)}`;
}

async function fetchJson(url, start) {
  // Upstream paginates only when the page offset comes in the POST body (DataTables style).
  const body = new URLSearchParams({
    sEcho: '2',
    iColumns: '15',
    sColumns: '',
    iDisplayStart: String(start ?? 0),
    iDisplayLength: String(PAGE_SIZE),
    sSearch: '',
    bRegex: 'false',
    iSortCol_0: '0',
    sSortDir_0: 'asc',
    iSortingCols: '1',
  });
  const res = await fetch(url, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(30000),
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': SOURCE_BASE + '/',
      'Origin': SOURCE_BASE,
    },
  });
  if (!res.ok) throw new Error(`Source returned ${res.status}`);
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(25000),
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  if (!res.ok) throw new Error(`Source returned ${res.status}`);
  return res.text();
}

function sourceUrl(stateId, start) {
  const q = new URLSearchParams({
    reservePriceMaxRange: '',
    reservePriceMinRange: '',
    state: String(stateId),
    propertytype: '',
    tmpAct: '0',
    search_input: '',
    city_name: '',
    bank_id: '',
    property_sub_type: '',
    budget_search: '',
    sEcho: '1',
    iDisplayStart: String(start),
    iDisplayLength: String(PAGE_SIZE),
  });
  return `${SOURCE_BASE}/home/liveAuctionDatatable?${q.toString()}`;
}

async function scrapeState(state) {
  const first = await fetchJson(sourceUrl(state.sourceId, 0), 0);
  const total = Number(first.iTotalRecords || 0);
  const raw = [...(first.aaData || [])];
  let got = raw.length;
  for (let start = PAGE_SIZE; start < total && start < 5000; start += PAGE_SIZE) {
    await sleep(60);
    const page = await fetchJson(sourceUrl(state.sourceId, 0), start);
    const rows = page.aaData || [];
    if (!rows.length) break;
    raw.push(...rows);
    got += rows.length;
  }
  if (raw.length < total) {
    throw new Error(`Only got ${raw.length} of ${total} rows`);
  }
  const seen = new Set();
  const items = [];
  for (const r of raw) {
    if (!r || r.length < 14) continue;
    const id = String(r[1] ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = normaliseTitle(r[3]);
    if (!title) continue;
    items.push({
      id,
      state: state.code,
      stateName: state.name,
      bank: normaliseTitle(r[2]),
      title,
      city: normaliseTitle(r[4]),
      auctionDate: normaliseTitle(r[5]),
      reservePrice: Number(r[6]) || 0,
      emd: Number(r[7]) || 0,
      act: normaliseTitle(r[8]),
      drt: normaliseTitle(r[9]),
      refId: String(r[10] ?? ''),
      assetType: normaliseTitle(r[12]),
      category: normaliseTitle(r[13]),
      url: `${SOURCE_BASE}/home/intpop/${encodeURIComponent(id)}`,
    });
  }
  return { total, items };
}

async function scrapeAll() {
  const startedAt = new Date().toISOString();
  const errors = [];
  let items = [];
  for (const state of STATES) {
    try {
      const res = await scrapeState(state);
      items = items.concat(res.items);
    } catch (err) {
      errors.push(`${state.name}: ${err.message}`);
    }
  }

  // Drop duplicates by content.
  const seen = new Set();
  const unique = [];
  for (const it of items) {
    const k = dedupeKey(it);
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(it);
  }

  // State medians for land-type listings only.
  const medians = {};
  for (const st of STATES) {
    const prices = unique.filter((x) => x.state === st.code && isLand(x.category) && x.reservePrice > 0).map((x) => x.reservePrice);
    medians[st.code] = median(prices);
  }

  for (const it of unique) {
    const s = scoreDeal(it, medians[it.state]);
    Object.assign(it, s);
    it.isLand = isLand(it.category);
  }
  unique.sort((a, b) => b.score - a.score || a.reservePrice - b.reservePrice);

  const payload = {
    updatedAt: new Date().toISOString(),
    startedAt,
    source: 'bankeauctions.com public upcoming-auction feed',
    sourceNote: 'Bank and tribunal (SARFAESI / DRT) e-auctions listed on bankeauctions.com. Verify every listing on the source page and in the sale notice.',
    medians,
    errors,
    counts: {
      total: unique.length,
      land: unique.filter((x) => x.isLand).length,
      MH: unique.filter((x) => x.state === 'MH').length,
      MP: unique.filter((x) => x.state === 'MP').length,
      MH_land: unique.filter((x) => x.state === 'MH' && x.isLand).length,
      MP_land: unique.filter((x) => x.state === 'MP' && x.isLand).length,
    },
    items: unique,
  };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2));
  return payload;
}

// ---------- Price history sources ----------

function parseQuarterLabel(label) {
  // e.g. "Oct-Dec'25" -> last day of Dec 2025
  const m = String(label).match(/^[A-Za-z]{3}-([A-Za-z]{3})'(\d{2})$/);
  if (!m) return null;
  const endMonth = { Mar: 2, Jun: 5, Sep: 8, Dec: 11 }[m[1]];
  if (endMonth === undefined) return null;
  return new Date(2000 + Number(m[2]), endMonth + 1, 0);
}

function parseMbSeries(html) {
  const m = html.match(/"quarterValues":\[([^\]]*)\],"averageRangeValues":\[([^\]]*)\]/);
  if (!m) return null;
  const puMatch = html.match(/"pu":"([^"]+)"/);
  const pu = puMatch ? puMatch[1] : '';
  if (pu !== '/Sq-Yrd' && pu !== '/Sq-ft') return null;
  const qs = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  const vs = m[2].split(',').map((x) => Number(x.trim())).filter((v) => v > 0);
  if (!qs.length || qs.length !== vs.length) return null;
  const points = [];
  for (let i = 0; i < qs.length; i++) {
    const end = parseQuarterLabel(qs[i]);
    if (!end) continue;
    points.push({ label: qs[i], end: end.toISOString().slice(0, 10), value: vs[i] });
  }
  return points.length ? { unit: pu, points } : null;
}

async function scrapeMbCity(city) {
  const base = 'https://www.magicbricks.com/Property-Rates-Trends';
  const cityHtml = await fetchText(`${base}/ALL-RESIDENTIAL-rates-in-${city.name}`);
  const re = new RegExp(`/Property-Rates-Trends/Multistorey-Apartment-rates-([^"\\\\]+)-in-${city.name}`, 'g');
  const locs = [...new Set([...cityHtml.matchAll(re)].map((m) => m[1]))].slice(0, 15);
  const buckets = new Map();
  let sampled = 0;
  for (const loc of locs) {
    try {
      const page = await fetchText(`${base}/Residential-Plot-rates-${loc}-in-${city.name}`);
      const s = parseMbSeries(page);
      if (s) {
        sampled++;
        for (const p of s.points) {
          const k = `${p.label}|${s.unit}`;
          if (!buckets.has(k)) buckets.set(k, { label: p.label, end: p.end, unit: s.unit, values: [] });
          buckets.get(k).values.push(p.value);
        }
      }
    } catch { /* skip locality without a plot rate page */ }
    await sleep(70);
  }
  if (!sampled) return null;
  const byUnit = {};
  for (const b of buckets.values()) {
    (byUnit[b.unit] = byUnit[b.unit] || []).push({ label: b.label, end: b.end, value: median(b.values) });
  }
  const unit = Object.keys(byUnit).sort((a, b) => byUnit[b].length - byUnit[a].length)[0];
  const points = byUnit[unit].sort((a, b) => a.end.localeCompare(b.end));
  return {
    state: city.state,
    city: city.name,
    unit,
    sampled,
    localities: locs.length,
    points,
    url: `${base}/ALL-RESIDENTIAL-rates-in-${city.name}`,
  };
}

function parseIndianMoney(s) {
  const t = String(s).replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
  const m = t.match(/([\d.]+)\s*(Crore|Lakh)/i);
  if (!m) return null;
  const v = parseFloat(m[1]);
  return Math.round(m[2].toLowerCase() === 'crore' ? v * 1e7 : v * 1e5);
}

async function scrapeGmoreState(g) {
  const html = await fetchText(`https://www.gmore.app/farm-land-prices/${g.slug}`);
  const month = (html.match(/Farm land prices,\s*(?:<!-- -->)?\s*([A-Za-z]+ \d{4})/) || [])[1] || null;
  const rows = [...html.matchAll(/<tr><th[^>]*><a[^>]*href="\/farm-land-prices\/[a-z-]+\/([a-z-]+)"[^>]*>([^<]+)<\/a><\/th><td[^>]*>([^<]*(?:<!-- -->[^<]*)*)<\/td>/g)];
  const districts = [];
  for (const r of rows) {
    const perAcre = parseIndianMoney(r[3]);
    if (perAcre > 0) districts.push({ name: r[2].trim(), slug: r[1], perAcre });
  }
  if (!districts.length) throw new Error('No district rows found');
  return {
    state: g.state,
    stateName: g.name,
    month,
    count: districts.length,
    medianPerAcre: median(districts.map((d) => d.perAcre)),
    districts,
    url: `https://www.gmore.app/farm-land-prices/${g.slug}`,
  };
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx]); } catch { out[idx] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function scrapeMarket() {
  const startedAt = new Date().toISOString();
  const errors = [];
  const cities = (await mapPool(MB_CITIES, 4, async (c) => {
    try { return await scrapeMbCity(c); } catch (e) { errors.push(`MagicBricks ${c.name}: ${e.message}`); return null; }
  })).filter(Boolean);

  const gmoreStates = {};
  await mapPool(GMORE_STATES, 2, async (g) => {
    try { gmoreStates[g.state] = await scrapeGmoreState(g); } catch (e) { errors.push(`Gmore ${g.name}: ${e.message}`); }
  });

  const payload = {
    updatedAt: new Date().toISOString(),
    startedAt,
    errors,
    magicbricks: {
      name: 'MagicBricks',
      url: 'https://www.magicbricks.com/',
      note: 'Asking rates for residential plots by locality, published once a quarter. Not a sale price.',
      cities,
    },
    gmore: {
      name: 'Gmore',
      url: 'https://www.gmore.app/',
      note: 'Asking prices of farms of one acre or more, by district, refreshed each month. Not a sale price.',
      states: gmoreStates,
    },
  };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MARKET_FILE, JSON.stringify(payload, null, 2));
  return payload;
}

// ---------- Daily snapshots (our own price tracker) ----------

function loadHistory() {
  try {
    const h = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (h && Array.isArray(h.snapshots)) return h;
  } catch { /* first run */ }
  return { snapshots: [] };
}

function saveHistory(h) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(h, null, 2));
}

function recordSnapshot(listings, market) {
  const date = (listings.updatedAt || new Date().toISOString()).slice(0, 10);
  const h = loadHistory();
  const snap = { date, auction: {}, gmore: {} };
  for (const st of STATES) {
    const land = listings.items.filter((x) => x.state === st.code && x.isLand && x.reservePrice > 0);
    snap.auction[st.code] = { median: listings.medians[st.code] || 0, count: land.length };
  }
  const gm = (market && market.gmore && market.gmore.states) || {};
  for (const st of STATES) {
    if (gm[st.code]) snap.gmore[st.code] = { medianPerAcre: gm[st.code].medianPerAcre, month: gm[st.code].month, count: gm[st.code].count };
  }
  h.snapshots = h.snapshots.filter((s) => s.date !== date);
  h.snapshots.push(snap);
  h.snapshots.sort((a, b) => a.date.localeCompare(b.date));
  h.updatedAt = new Date().toISOString();
  saveHistory(h);
  return h;
}

// ---------- Cache and refresh ----------

let cache = null;
let market = null;
try { cache = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { cache = null; }
try { market = JSON.parse(fs.readFileSync(MARKET_FILE, 'utf8')); } catch { market = null; }

let refreshing = null;
function refresh() {
  if (!refreshing) {
    refreshing = (async () => {
      const [listings, mk] = await Promise.all([
        scrapeAll(),
        scrapeMarket().catch(() => null),
      ]);
      cache = listings;
      if (mk) market = mk;
      try { recordSnapshot(listings, market); } catch (e) { listings.errors = (listings.errors || []).concat(`History: ${e.message}`); }
      return listings;
    })().finally(() => { refreshing = null; });
  }
  return refreshing;
}

// ---------- Price history view ----------

function buildTrend(listings, marketData) {
  const hist = loadHistory();
  const snaps = hist.snapshots || [];
  const now = Date.now();

  function pick(getter, daysAgo, tolerance) {
    const target = now - daysAgo * DAY;
    let best = null;
    for (const s of snaps) {
      const v = getter(s);
      if (v == null || !(v > 0)) continue;
      const diff = Math.abs(Date.parse(s.date) - target);
      if (!best || diff < best.diff) best = { diff, date: s.date, value: v };
    }
    if (best && best.diff <= tolerance * DAY) return { value: best.value, date: best.date };
    return null;
  }

  function pickSeries(points, daysAgo, tolerance) {
    const target = now - daysAgo * DAY;
    let best = null;
    for (const p of points) {
      const diff = Math.abs(Date.parse(p.end) - target);
      if (!best || diff < best.diff) best = { diff, date: p.end, value: p.value, label: p.label };
    }
    if (best && best.diff <= tolerance * DAY) return { value: best.value, date: best.date, label: best.label };
    return null;
  }

  const rows = [];

  // 1. Bank e-auction land: median reserve price (our own daily snapshot).
  for (const st of STATES) {
    const nowVal = listings && listings.medians ? listings.medians[st.code] : 0;
    rows.push({
      group: 'Bank e-auctions',
      source: 'bankeauctions.com',
      link: 'https://www.bankeauctions.com/',
      area: st.name,
      metric: 'Median reserve price of land listings',
      unit: 'inr',
      basis: 'Reserve prices set by banks for upcoming land auctions. Our own tracker saves one snapshot each day.',
      values: {
        y1: pick((s) => s.auction && s.auction[st.code] && s.auction[st.code].median, 365, 45),
        m3: pick((s) => s.auction && s.auction[st.code] && s.auction[st.code].median, 90, 30),
        m1: pick((s) => s.auction && s.auction[st.code] && s.auction[st.code].median, 30, 15),
        now: nowVal ? { value: nowVal, date: (listings.updatedAt || '').slice(0, 10) } : null,
      },
    });
  }

  // 2. MagicBricks plot asking rates (quarterly) per state.
  const mb = (marketData && marketData.magicbricks && marketData.magicbricks.cities) || [];
  for (const st of STATES) {
    const cs = mb.filter((c) => c.state === st.code && c.unit === '/Sq-Yrd' && c.points && c.points.length && (now - Date.parse(c.points[c.points.length - 1].end)) < 120 * DAY);
    if (!cs.length) continue;
    const byLabel = new Map();
    for (const c of cs) {
      for (const p of c.points) {
        if (!byLabel.has(p.label)) byLabel.set(p.label, { label: p.label, end: p.end, values: [] });
        byLabel.get(p.label).values.push(p.value);
      }
    }
    const points = [...byLabel.values()].map((b) => ({ label: b.label, end: b.end, value: median(b.values) })).sort((a, b) => a.end.localeCompare(b.end));
    const latest = points[points.length - 1];
    rows.push({
      group: 'MagicBricks plot rates',
      source: 'magicbricks.com',
      link: cs[0].url || 'https://www.magicbricks.com/',
      area: st.name,
      metric: `Median asking rate for residential plots (₹/sq yd), ${cs.map((c) => c.city).join(', ')}`,
      unit: 'sqyd',
      basis: `Locality asking rates collected by MagicBricks, published quarterly. Built from ${cs.length} cit${cs.length === 1 ? 'y' : 'ies'}.`,
      values: {
        y1: pickSeries(points, 365, 75),
        m3: pickSeries(points, 90, 45),
        m1: null,
        now: latest ? { value: latest.value, date: latest.end, label: latest.label } : null,
      },
    });
  }

  // 3. Gmore farm land asking price per acre (monthly).
  const gm = (marketData && marketData.gmore && marketData.gmore.states) || {};
  for (const st of STATES) {
    const g = gm[st.code];
    if (!g) continue;
    rows.push({
      group: 'Gmore farm land',
      source: 'gmore.app',
      link: g.url,
      area: st.name,
      metric: `Median asking price of farm land (₹ per acre), ${g.count} districts`,
      unit: 'inr',
      basis: `Asking prices of farms of one acre or more, refreshed ${g.month || 'each month'}. Asking price, not a sale price.`,
      values: {
        y1: pick((s) => s.gmore && s.gmore[st.code] && s.gmore[st.code].medianPerAcre, 365, 45),
        m3: pick((s) => s.gmore && s.gmore[st.code] && s.gmore[st.code].medianPerAcre, 90, 30),
        m1: pick((s) => s.gmore && s.gmore[st.code] && s.gmore[st.code].medianPerAcre, 30, 15),
        now: { value: g.medianPerAcre, date: null, label: g.month || null },
      },
    });
  }

  return {
    updatedAt: new Date().toISOString(),
    marketUpdatedAt: marketData ? marketData.updatedAt : null,
    historyStart: snaps.length ? snaps[0].date : null,
    snapshotCount: snaps.length,
    windows: [
      { key: 'y1', label: '1 year ago' },
      { key: 'm3', label: '3 months ago' },
      { key: 'm1', label: '1 month ago' },
      { key: 'now', label: 'Now' },
    ],
    rows,
    errors: [].concat((listings && listings.errors) || [], (marketData && marketData.errors) || []),
  };
}

// ---------- HTTP ----------

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon' };

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function filterDeals(payload, q) {
  let items = payload.items || [];
  const state = (q.get('state') || 'ALL').toUpperCase();
  const category = q.get('category') || 'all';
  const term = (q.get('q') || '').trim().toLowerCase();
  const sort = q.get('sort') || 'score';
  const maxPrice = Number(q.get('maxPrice') || 0);

  if (state === 'MH' || state === 'MP') items = items.filter((x) => x.state === state);
  if (category === 'land') items = items.filter((x) => x.isLand);
  if (maxPrice > 0) items = items.filter((x) => x.reservePrice <= maxPrice);
  if (term) {
    items = items.filter((x) => [x.title, x.city, x.bank, x.category, x.stateName].join(' ').toLowerCase().includes(term));
  }
  if (sort === 'date') items = [...items].sort((a, b) => (parseDate(a.auctionDate) || 0) - (parseDate(b.auctionDate) || 0));
  else if (sort === 'price') items = [...items].sort((a, b) => a.reservePrice - b.reservePrice);
  else items = [...items].sort((a, b) => b.score - a.score || a.reservePrice - b.reservePrice);

  return items;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const p = url.pathname;

    if (p === '/api/deals' && req.method === 'GET') {
      if (!cache) await refresh();
      const items = filterDeals(cache, url.searchParams);
      const limit = Number(url.searchParams.get('limit') || 0);
      sendJson(res, 200, {
        updatedAt: cache.updatedAt,
        source: cache.source,
        sourceNote: cache.sourceNote,
        medians: cache.medians,
        errors: cache.errors,
        counts: cache.counts,
        returned: Math.min(items.length, limit || items.length),
        items: limit ? items.slice(0, limit) : items,
      });
      return;
    }

    if (p === '/api/trend' && req.method === 'GET') {
      if (!cache) await refresh();
      sendJson(res, 200, buildTrend(cache, market));
      return;
    }

    if (p === '/api/refresh' && req.method === 'POST') {
      const payload = await refresh();
      sendJson(res, 200, { ok: true, updatedAt: payload.updatedAt, counts: payload.counts, errors: payload.errors });
      return;
    }

    if (p === '/api/status' && req.method === 'GET') {
      sendJson(res, 200, {
        hasData: !!cache,
        updatedAt: cache ? cache.updatedAt : null,
        marketUpdatedAt: market ? market.updatedAt : null,
        counts: cache ? cache.counts : null,
        refreshing: !!refreshing,
        source: SOURCE_BASE,
      });
      return;
    }

    if (p.startsWith('/api/')) { sendJson(res, 404, { error: 'Not found' }); return; }
    serveStatic(req, res, p);
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

if (process.argv.includes('--scrape-only')) {
  refresh()
    .then((p) => {
      console.log(`Scraped ${p.counts.total} listings (${p.counts.land} land). Errors: ${p.errors.length}`);
      console.log(p.counts);
      if (market) console.log(`Market: ${market.magicbricks.cities.length} MagicBricks cities, ${Object.keys(market.gmore.states).length} Gmore states. Errors: ${market.errors.length}`);
      console.log(market ? market.errors : '');
      process.exit(0);
    })
    .catch((e) => { console.error('Scrape failed:', e.message); process.exit(1); });
} else {
  server.listen(PORT, HOST, () => {
    console.log(`Land Deal Radar running at http://${HOST}:${PORT}`);
    if (!cache) {
      console.log('No cached data. Scraping now...');
      refresh().then((p) => console.log(`Ready: ${p.counts.total} listings`)).catch((e) => console.error('Initial scrape failed:', e.message));
    }
  });
}
