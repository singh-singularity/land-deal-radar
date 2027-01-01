'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const createMarketPrices = require('./market-prices');
const createGovtAuctions = require('./govt-auctions');
const createPriceHistory = require('./price-history');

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

const LAND_CATEGORIES = new Set(['Agricultural land', 'Agriculture', 'Land', 'Residential Plot', 'Commercial land', 'Commercial Vacant Land', 'Industrial Land', 'Plot', 'Vacant Land', 'Conditional Non Agricultural Land', 'Commercial  Residential Plot', 'Govt plot e-auction', 'Govt land e-auction']);

const ROAD_WORDS = /(national highway|state highway|highway|expressway|bypass|by pass|ring road|nh[-\s]?\d|sh[-\s]?\d|main road)|(\bnh\b)|(\bsh\b)/i;
const SURVEY_WORDS = /(survey no|sy\.?\s*no|gat no|khasra|khatauni|plot no|s\.?\s*no)/i;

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

// ---------- Modules ----------

const { scrapeMarket, mapPool } = createMarketPrices({ fetchText, sleep, median, DATA_DIR, MARKET_FILE });
const { scrapeGovtAuctions } = createGovtAuctions({ UA, CORRIDORS, normaliseTitle, fetchText, sleep, mapPool });
const {
  loadHistory,
  recordSnapshot,
  buildTrend,
  scheduleDailySnapshot,
  getNextSnapshotAt,
  SNAPSHOT_TIME,
} = createPriceHistory({ STATES, DAY, DATA_DIR, HISTORY_FILE, refresh: (...args) => refresh(...args) });

async function scrapeAll() {
  const startedAt = new Date().toISOString();
  const errors = [];
  let items = [];
  const bankAndGovt = await Promise.all([
    (async () => {
      let bankItems = [];
      for (const state of STATES) {
        try {
          const res = await scrapeState(state);
          bankItems = bankItems.concat(res.items);
        } catch (err) {
          errors.push(`${state.name}: ${err.message}`);
        }
      }
      return bankItems.map((it) => ({ ...it, kind: 'bank', source: 'bankeauctions.com' }));
    })(),
    scrapeGovtAuctions(),
  ]);
  items = bankAndGovt[0].concat(bankAndGovt[1].items);
  errors.push(...bankAndGovt[1].errors);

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
    source: 'bankeauctions.com public feed, MHADA e-auction (Govt of Maharashtra) and MSTC property e-auction',
    sourceNote: 'Bank and tribunal (SARFAESI / DRT) e-auctions from bankeauctions.com, plus government land plots from MHADA e-auction. Verify every listing on the source page and in the sale notice.',
    medians,
    errors,
    counts: {
      total: unique.length,
      land: unique.filter((x) => x.isLand).length,
      MH: unique.filter((x) => x.state === 'MH').length,
      MP: unique.filter((x) => x.state === 'MP').length,
      MH_land: unique.filter((x) => x.state === 'MH' && x.isLand).length,
      MP_land: unique.filter((x) => x.state === 'MP' && x.isLand).length,
      bank: unique.filter((x) => x.kind === 'bank').length,
      govt: unique.filter((x) => x.kind === 'govt').length,
      govt_closed: unique.filter((x) => x.kind === 'govt' && x.closed).length,
    },
    items: unique,
  };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2));
  return payload;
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
  const kind = q.get('kind') || 'all';
  const term = (q.get('q') || '').trim().toLowerCase();
  const sort = q.get('sort') || 'score';
  const maxPrice = Number(q.get('maxPrice') || 0);

  if (state === 'MH' || state === 'MP') items = items.filter((x) => x.state === state);
  if (category === 'land') items = items.filter((x) => x.isLand);
  if (kind === 'bank' || kind === 'govt') items = items.filter((x) => x.kind === kind);
  if (maxPrice > 0) items = items.filter((x) => x.reservePrice <= maxPrice);
  if (term) {
    items = items.filter((x) => [x.title, x.city, x.bank, x.category, x.stateName].join(' ').toLowerCase().includes(term));
  }
  if (sort === 'date') items = [...items].sort((a, b) => (parseDate(a.auctionDate) || 0) - (parseDate(b.auctionDate) || 0));
  else if (sort === 'price') items = [...items].sort((a, b) => a.reservePrice - b.reservePrice);
  else items = [...items].sort((a, b) => Number(!!a.closed) - Number(!!b.closed) || b.score - a.score || a.reservePrice - b.reservePrice);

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
        snapshotTime: SNAPSHOT_TIME,
        nextSnapshotAt: getNextSnapshotAt(),
        snapshots: loadHistory().snapshots.map((s) => s.date),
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
      const snaps = loadHistory().snapshots;
      console.log(`Price history snapshots: ${snaps.length} (latest ${snaps.length ? snaps[snaps.length - 1].date : 'none'})`);
      process.exit(0);
    })
    .catch((e) => { console.error('Scrape failed:', e.message); process.exit(1); });
} else {
  server.listen(PORT, HOST, () => {
    console.log(`Land Deal Radar running at http://${HOST}:${PORT}`);
    const next = scheduleDailySnapshot();
    console.log(`Daily snapshot at ${next.toLocaleString()} (local time). Change it with SNAPSHOT_TIME=HH:MM.`);
    if (!cache) {
      console.log('No cached data. Scraping now...');
      refresh().then((p) => console.log(`Ready: ${p.counts.total} listings`)).catch((e) => console.error('Initial scrape failed:', e.message));
    } else {
      // Save today's snapshot now if the server was started after the scheduled time (or on a new day).
      const today = new Date().toISOString().slice(0, 10);
      const snaps = loadHistory().snapshots;
      if (!snaps.some((s) => s.date === today)) {
        console.log('No snapshot for today yet. Scraping now...');
        refresh().then((p) => console.log(`Snapshot saved for ${today}: ${p.counts.total} listings`)).catch((e) => console.error('Snapshot failed:', e.message));
      }
    }
  });
}
