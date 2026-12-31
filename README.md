# Land Deal Radar

Scrapes upcoming bank-auction land listings in Maharashtra and Madhya Pradesh and ranks them. Also shows land price history for 1 year ago, 3 months ago, 1 month ago and now from public sources.

## Run

```bash
npm run scrape     # fetch fresh data once (about 1 minute)
npm start          # start at http://127.0.0.1:3000
```

No dependencies. Needs Node 18 or newer. Set `PORT` to change the port.

## Sources

| Source | What we take | Type |
| --- | --- | --- |
| [bankeauctions.com](https://www.bankeauctions.com/) | Upcoming bank / tribunal e-auction listings: title, district, reserve price, EMD, auction date | Public auction feed |
| [magicbricks.com](https://www.magicbricks.com/) | Residential plot asking rates by locality (₹ per sq yd), by quarter | Property portal |
| [gmore.app](https://www.gmore.app/) | Farm land asking price per acre by district, by month | Land marketplace |
| [Maharashtra eASR](https://easr.igrmaharashtra.gov.in/) | Official ready reckoner rates (check link only) | Government |
| [MP IGR](https://mpigr.gov.in/) | Official collector guideline rates (check link only) | Government |
| [NHB RESIDEX](https://residex.nhbonline.org.in/) | City housing price index (check link only) | Government |

## How the score works (0–100)

- +30 in a main highway / ring-road corridor district, +20 in a secondary one
- +15 notice mentions a highway, bypass or main road
- +15 land-type asset (not a flat or building)
- +20 reserve price is below the state median for land (+14 near median, +8 above, +2 far above)
- +10 auction date is upcoming
- +5 survey / gat / khasra number given

The score is a first filter only. It is not a valuation.

## Price history

- Each refresh saves one daily snapshot per state in `data/history.json` (bank e-auction median land reserve, Gmore median asking price per acre).
- The 1-month, 3-month and 1-year windows fill in as snapshots build up.
- MagicBricks plot rates are quarterly, so they show 1 year, 3 months and now, but no 1-month value.

## Files

- `server.js` — scrapers, scoring, price history, API (`/api/deals`, `/api/trend`, `/api/refresh`, `/api/status`)
- `public/` — single page UI
- `data/` — local cache (created by the scrape, not tracked in git)
- `bank-auction-land-checklist.md`, `plot-due-diligence-sheet.md` — checklists to use before bidding

## Note

Every listing can change or be withdrawn. Verify the title, land record, zoning and acquisition notice, and the bank's sale notice, before you pay any EMD.
