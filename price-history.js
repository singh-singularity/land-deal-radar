'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DAY = 86400000;

module.exports = function createPriceHistory({ STATES, DATA_DIR, HISTORY_FILE, refresh }) {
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

  // ---------- Daily snapshot schedule (in-process) ----------

  // Fires once a day at SNAPSHOT_TIME (local time, HH:MM, default 06:00) while the server runs.
  const SNAPSHOT_TIME = (process.env.SNAPSHOT_TIME || '06:00').trim();
  let snapshotTimer = null;
  let nextSnapshotAt = null;

  function nextSnapshotDate(now = new Date()) {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(SNAPSHOT_TIME);
    const hh = m ? Number(m[1]) : 6;
    const mm = m ? Number(m[2]) : 0;
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    return next;
  }

  function getNextSnapshotAt() {
    return nextSnapshotAt;
  }

  function scheduleDailySnapshot() {
    const next = nextSnapshotDate();
    nextSnapshotAt = next.toISOString();
    snapshotTimer = setTimeout(async () => {
      try {
        const p = await refresh();
        const snaps = loadHistory().snapshots;
        const last = snaps[snaps.length - 1];
        console.log(`[snapshot] saved ${last ? last.date : 'none'} (listings ${p.counts.total}, errors ${p.errors.length})`);
      } catch (e) {
        console.error('[snapshot] failed:', e.message);
      }
      scheduleDailySnapshot();
    }, Math.max(1000, next - Date.now()));
    if (snapshotTimer.unref) snapshotTimer.unref();
    return next;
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

    // 2. MagicBricks plot asking rates (quarterly), one row per city. No state blend.
    const mb = (marketData && marketData.magicbricks && marketData.magicbricks.cities) || [];
    for (const st of STATES) {
      const cs = mb
        .filter((c) => c.state === st.code && c.unit === '/Sq-Yrd' && c.points && c.points.length && (now - Date.parse(c.points[c.points.length - 1].end)) < 120 * DAY)
        .sort((a, b) => a.city.localeCompare(b.city));
      for (const c of cs) {
        const points = [...c.points].sort((a, b) => a.end.localeCompare(b.end));
        const latest = points[points.length - 1];
        rows.push({
          group: 'MagicBricks plot rates',
          source: 'magicbricks.com',
          link: c.url || 'https://www.magicbricks.com/',
          area: `${c.city} (${st.code})`,
          metric: `Median asking rate for residential plots (₹/sq yd), ${c.city}`,
          unit: 'sqyd',
          basis: `City median of ${c.sampled} localit${c.sampled === 1 ? 'y' : 'ies'} with a plot rate page (out of ${c.localities} checked). MagicBricks publishes these asking rates once a quarter.`,
          sampleCount: c.sampled,
          sampleOf: c.localities,
          values: {
            y1: pickSeries(points, 365, 75),
            m3: pickSeries(points, 90, 45),
            m1: null,
            now: latest ? { value: latest.value, date: latest.end, label: latest.label } : null,
          },
        });
      }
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
      oneMonth: {
        filledRows: rows.filter((r) => r.values && r.values.m1).length,
        totalRows: rows.length,
        fillsFrom: snaps.length ? new Date(Date.parse(snaps[0].date) + 30 * DAY).toISOString().slice(0, 10) : null,
        reason: 'No public source gives a land price from one month ago for Maharashtra or Madhya Pradesh. MagicBricks and NHB RESIDEX publish once a quarter. Gmore shows only its latest month (October 2026) and keeps no past months. Bank auction sites list live auctions only. No web archive has snapshots of these price pages for the last month. This tracker saves one snapshot each day, so the 1-month column fills from the date below.',
      },
      errors: [].concat((listings && listings.errors) || [], (marketData && marketData.errors) || []),
    };
  }
  return { loadHistory, recordSnapshot, buildTrend, scheduleDailySnapshot, getNextSnapshotAt, SNAPSHOT_TIME };
};
