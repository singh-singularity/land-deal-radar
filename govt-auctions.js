'use strict';

// Government e-auction sources (official sites).
// MHADA (Govt of Maharashtra) publishes plots and shops for e-auction on public pages.
const MHADA_BASE = 'https://eauction.mhada.gov.in';
const MHADA_BOARDS = [
  { slug: 'eAuctionMumbaiMhadaPlots', city: 'Mumbai', name: 'MHADA Mumbai Board plots', plots: true },
  { slug: 'eAuctionNagpurMhadaShopsAndPlots', city: 'Nagpur', name: 'MHADA Nagpur Board plots', plots: true },
  { slug: 'eAuctionPuneMhada', city: 'Pune', name: 'MHADA Pune Board', plots: false },
  { slug: 'eAuctionNashikMhada', city: 'Nashik', name: 'MHADA Nashik Board', plots: false },
  { slug: 'eAuctionKonkan', city: 'Thane', name: 'MHADA Konkan Board', plots: false },
  { slug: 'eAuctionChhatrapatiSambhajinagar', city: 'Chhatrapati Sambhajinagar', name: 'MHADA Sambhajinagar Board', plots: false },
];
const MHADA_PLOT_WORDS = /(plot|land|site no|survey|sy\.?\s*no|gat\s*no|gut\s*no|khasra|amenity|commercial)/i;
const MSTC_UPCOMING_URL = 'https://mstcecommerce.com/auctionhome/ibapi/upcoming_auctions.jsp';

module.exports = function createGovtAuctions({ UA, CORRIDORS, normaliseTitle, fetchText, sleep, mapPool }) {
  // ---------- Government e-auction sources ----------

  function cellText(html) {
    return String(html || '').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
  }

  function isoDay(s) {
    const m = String(s || '').match(/(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
  }

  function districtInText(text) {
    const t = String(text || '').toLowerCase();
    for (const st of Object.keys(CORRIDORS)) {
      for (const d of [...CORRIDORS[st].A, ...CORRIDORS[st].B]) {
        if (new RegExp(`\\b${d.toLowerCase().replace(/[^a-z ]/g, '')}\\b`).test(t)) return d;
      }
    }
    return '';
  }

  // MHADA pages set a session cookie and bounce between http and https. Follow the hops by hand.
  async function mhadaFetch(url, jar) {
    let cur = url;
    for (let hop = 0; hop < 8; hop++) {
      const res = await fetch(cur, {
        redirect: 'manual',
        signal: AbortSignal.timeout(25000),
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9', ...(jar.cookie ? { Cookie: jar.cookie } : {}) },
      });
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const c of setCookies) {
        const kv = c.split(';')[0];
        if (kv) jar.cookie = kv;
      }
      const loc = res.headers.get('location');
      if (loc && res.status >= 300 && res.status < 400) {
        cur = new URL(loc, cur).toString();
        continue;
      }
      if (!res.ok) throw new Error(`Source returned ${res.status}`);
      return { html: await res.text(), url: cur };
    }
    throw new Error('Too many redirects');
  }

  function parseMhadaRows(html) {
    const out = [];
    for (const tb of html.matchAll(/<tbody[^>]*>([\s\S]*?)<\/tbody>/gi)) {
      for (const tr of tb[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => cellText(c[1]));
        if (cells.length >= 5 && /^\d+$/.test(cells[0] || '')) {
          out.push({ sn: Number(cells[0]), title: cells[1], details: cells[2], emdEnd: cells[3], closeEnd: cells[4] });
        }
      }
    }
    return out;
  }

  async function scrapeMhadaBoard(board) {
    const jar = { cookie: '' };
    let page = await mhadaFetch(`${MHADA_BASE}/${board.slug}`, jar);
    const items = [];
    const seen = new Set();
    for (let n = 0; n < 6; n++) {
      for (const row of parseMhadaRows(page.html)) {
        const title = normaliseTitle(row.title);
        if (!title || /^document\b/i.test(title)) continue;
        const day = isoDay(row.closeEnd) || isoDay(row.emdEnd);
        if (!day) continue;
        const land = board.plots || MHADA_PLOT_WORDS.test(`${title} ${row.details}`);
        if (!land) continue;
        const key = title.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const todayIso = new Date().toISOString().slice(0, 10);
        items.push({
          id: `mhada-${board.slug}-${row.sn}`,
          kind: 'govt',
          closed: day ? day < todayIso : false,
          source: board.name,
          state: 'MH',
          stateName: 'Maharashtra',
          bank: 'MHADA (Govt of Maharashtra)',
          title,
          city: districtInText(`${title} ${board.city}`) || board.city,
          auctionDate: day,
          reservePrice: 0,
          emd: 0,
          act: 'MHADA e-auction',
          drt: '',
          refId: '',
          assetType: 'Immovable property',
          category: board.plots ? 'Govt plot e-auction' : 'Govt land e-auction',
          url: `${MHADA_BASE}/${board.slug}`,
        });
      }
      const next = (page.html.match(/<a[^>]*rel="next"[^>]*href="([^"]+)"/i) || [])[1];
      if (!next) break;
      await sleep(150);
      page = await mhadaFetch(new URL(next, page.url).toString(), jar);
    }
    return items;
  }

  // MSTC Limited (Govt of India PSU) public table of live / upcoming property e-auctions.
  async function scrapeMstcUpcoming() {
    const html = await fetchText(MSTC_UPCOMING_URL);
    const items = [];
    for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => cellText(c[1]));
      if (cells.length < 6 || !/^\d+$/.test(cells[0] || '')) continue;
      const title = normaliseTitle(cells[2] || cells[1]);
      if (!title) continue;
      const price = Math.round(Number(String(cells[3] || '').replace(/[^0-9.]/g, '')) || 0);
      items.push({
        id: `mstc-${cells[1]}`,
        kind: 'govt',
        source: 'MSTC e-auction',
        state: 'MH',
        stateName: 'Maharashtra',
        bank: 'MSTC Limited (Govt of India)',
        title,
        city: districtInText(title),
        auctionDate: isoDay(cells[6]) || isoDay(cells[5]),
        reservePrice: price,
        emd: Math.round(Number(String(cells[4] || '').replace(/[^0-9.]/g, '')) || 0),
        act: 'MSTC e-auction',
        drt: '',
        refId: cells[1],
        assetType: 'Immovable property',
        category: 'Govt land e-auction',
        url: MSTC_UPCOMING_URL,
      });
    }
    return items;
  }

  async function scrapeGovtAuctions() {
    const errors = [];
    let items = [];
    const boards = await mapPool(MHADA_BOARDS, 3, async (b) => {
      try { return await scrapeMhadaBoard(b); } catch (e) { errors.push(`${b.name}: ${e.message}`); return []; }
    });
    for (const b of boards) if (b) items = items.concat(b);
    try {
      items = items.concat(await scrapeMstcUpcoming());
    } catch (e) {
      errors.push(`MSTC: ${e.message}`);
    }
    return { items, errors };
  }
  return { scrapeGovtAuctions };
};
