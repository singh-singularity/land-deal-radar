'use strict';

const fs = require('node:fs');
const path = require('node:path');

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

module.exports = function createMarketPrices({ fetchText, sleep, median, DATA_DIR, MARKET_FILE }) {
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
  return { scrapeMarket, mapPool };
};
