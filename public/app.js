'use strict';

const state = { state: 'ALL', q: '', sort: 'score', landOnly: true, kind: 'all' };

const $ = (sel) => document.querySelector(sel);

function inr(n) {
  if (!n) return '—';
  if (n >= 1e7) return '₹ ' + (n / 1e7).toFixed(n >= 1e8 ? 1 : 2) + ' Cr';
  if (n >= 1e5) return '₹ ' + (n / 1e5).toFixed(n >= 1e6 ? 1 : 2) + ' L';
  return '₹ ' + new Intl.NumberFormat('en-IN').format(n);
}

function fullInr(n) {
  return n ? '₹ ' + new Intl.NumberFormat('en-IN').format(Math.round(n)) : '—';
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function scoreClass(score) {
  if (score >= 80) return 's-high';
  if (score >= 60) return 's-mid';
  return 's-low';
}

function card(it) {
  const chips = [
    `<span class="chip state">${esc(it.stateName)}</span>`,
    `<span class="chip kind">${it.kind === 'govt' ? 'Government e-auction' : 'Bank e-auction'}</span>`,
    it.closed ? '<span class="chip closed">Bid date passed</span>' : '',
    `<span class="chip">${esc(it.city || 'Unknown')}</span>`,
    `<span class="chip">${esc(it.category || '—')}</span>`,
    `<span class="chip">${esc(it.act || '—')}</span>`,
    `<span class="chip grade">${esc(it.grade)}</span>`,
  ].join('');
  const why = (it.why || []).slice(0, 4).map((w) => `<li>${esc(w)}</li>`).join('');
  const priceBlock = it.reservePrice
    ? `<div class="price">${esc(inr(it.reservePrice))}</div>
      <div class="sub">Reserve · EMD ${esc(inr(it.emd))}</div>`
    : `<div class="price">—</div>
      <div class="sub">Price not shown in the list. Open the notice.</div>`;
  return `
  <article class="card">
    <div class="score ${scoreClass(it.score)}">
      <div>
        <div class="n">${it.score}</div>
        <div class="l">score</div>
      </div>
    </div>
    <div class="body">
      <h3>${esc(it.bank || 'Auction')} — ${esc(it.category || 'Property')}</h3>
      <div class="meta">${chips}</div>
      <p class="desc" title="${esc(it.title)}">${esc(it.title)}</p>
      <ul class="why">${why}</ul>
    </div>
    <div class="side">
      ${priceBlock}
      <div class="sub">Auction: ${esc(it.auctionDate || '—')}</div>
      <a class="open" href="${esc(it.url)}" target="_blank" rel="noopener">Open listing ↗</a>
    </div>
  </article>`;
}

async function loadDeals() {
  const params = new URLSearchParams({
    state: state.state,
    category: state.landOnly ? 'land' : 'all',
    kind: state.kind,
    q: state.q,
    sort: state.sort,
  });
  const statusLine = $('#statusLine');
  statusLine.textContent = 'Loading…';
  try {
    const res = await fetch('/api/deals?' + params.toString());
    const data = await res.json();
    renderStats(data);
    renderUpdated(data);
    const deals = $('#deals');
    deals.innerHTML = data.items.map(card).join('');
    $('#empty').hidden = data.items.length > 0;
    statusLine.textContent = `${data.items.length} listing${data.items.length === 1 ? '' : 's'} · median land reserve: MH ${inr(data.medians?.MH)} · MP ${inr(data.medians?.MP)}`;
  } catch (err) {
    statusLine.textContent = 'Could not load deals: ' + err.message;
  }
}

function fmtCell(cell, unit) {
  if (!cell || cell.value == null) return '<span class="na">—</span>';
  let txt;
  if (unit === 'sqyd') txt = '₹ ' + new Intl.NumberFormat('en-IN').format(Math.round(cell.value)) + ' /sq yd';
  else txt = inr(cell.value);
  const sub = cell.label || cell.date || '';
  return `<b>${esc(txt)}</b>${sub ? `<span class="cellsub">${esc(sub)}</span>` : ''}`;
}

async function loadTrend() {
  try {
    const res = await fetch('/api/trend');
    const data = await res.json();
    renderTrend(data);
  } catch (err) {
    $('#trendTable').innerHTML = `<p class="na">Could not load price history: ${esc(err.message)}</p>`;
  }
}

function renderTrend(data) {
  const windows = data.windows || [];
  const rows = data.rows || [];
  const head = `<thead><tr><th>Source</th><th>Area</th><th>What it measures</th>${windows.map((w) => `<th>${esc(w.label)}</th>`).join('')}</tr></thead>`;
  const body = rows.map((r) => `
    <tr>
      <td><a href="${esc(r.link)}" target="_blank" rel="noopener">${esc(r.source)}</a></td>
      <td>${esc(r.area)}</td>
      <td>${esc(r.metric)}<div class="basis">${esc(r.basis || '')}</div></td>
      ${windows.map((w) => `<td>${fmtCell(r.values && r.values[w.key], r.unit)}</td>`).join('')}
    </tr>`).join('');
  $('#trendTable').innerHTML = `<div class="trend-scroll"><table class="trend-tbl">${head}<tbody>${body}</tbody></table></div>`;
  const note = $('#trendNote');
  if (note) {
    const om = data.oneMonth || {};
    const parts = [];
    parts.push('MagicBricks shows one row per city, with the number of localities used. It publishes plot rates once a quarter, so it has no 1-month value.');
    if (om.filledRows) parts.push(`${om.filledRows} of ${om.totalRows} rows have a 1-month value.`);
    else {
      parts.push('Why the 1-month column is empty now: ' + (om.reason || 'no public source gives a land price from one month ago.') + (om.fillsFrom ? ` 1-month values start on ${om.fillsFrom}.` : ''));
    }
    parts.push('— means the source does not publish that time window.');
    if (data.historyStart) parts.push(`Our snapshots start ${data.historyStart}.`);
    note.textContent = parts.join(' ');
  }
}

function renderUpdated(data) {
  $('#updated').textContent = 'Data updated: ' + new Date(data.updatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
}

function renderStats(data) {
  const c = data.counts || {};
  const stats = [
    ['Listings tracked', c.total ?? 0],
    ['Land & plots', c.land ?? 0],
    ['Government e-auctions', c.govt ?? 0],
    ['Maharashtra', c.MH ?? 0],
    ['MP', c.MP ?? 0],
    ['MH land', c.MH_land ?? 0],
    ['MP land', c.MP_land ?? 0],
  ];
  $('#stats').innerHTML = stats.map(([k, v]) => `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`).join('');
}

let searchTimer = null;

function bind() {
  $('#stateTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    btn.classList.add('active');
    state.state = btn.dataset.state;
    loadDeals();
  });
  $('#search').addEventListener('input', (e) => {
    state.q = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadDeals, 250);
  });
  $('#sort').addEventListener('change', (e) => { state.sort = e.target.value; loadDeals(); });
  $('#kind').addEventListener('change', (e) => { state.kind = e.target.value; loadDeals(); });
  $('#landOnly').addEventListener('change', (e) => { state.landOnly = e.target.checked; loadDeals(); });

  $('#refresh').addEventListener('click', async () => {
    const btn = $('#refresh');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = 'Scraping…';
    $('#statusLine').textContent = 'Fetching latest listings and price history… this can take about a minute.';
    try {
      const res = await fetch('/api/refresh', { method: 'POST' });
      const data = await res.json();
      if (!data.ok) throw new Error('Refresh failed');
      await loadDeals();
      await loadTrend();
    } catch (err) {
      $('#statusLine').textContent = 'Refresh failed: ' + err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });
}

bind();
loadDeals();
loadTrend();
