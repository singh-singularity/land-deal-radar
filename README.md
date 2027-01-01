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
| [MHADA e-auction](https://eauction.mhada.gov.in/) | Plots and land for e-auction by MHADA (Govt of Maharashtra): board, plot, district, EMD and bid end date | Government |
| [MSTC property e-auction](https://www.mstcecommerce.com/auctionhome/propsearch/index.jsp) | Public table of live / upcoming MSTC property e-auctions (often empty) | Government (PSU) |
| [eAuction India](https://eauction.gov.in/) | Official NIC e-auction portal (check link only) | Government |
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

- Each refresh saves one daily snapshot per state in `data/history.json` (bank e-auction median land reserve, Gmore median asking price per acre). A second refresh on the same day replaces that day's snapshot, so you always get one snapshot per day.
- The 1-month, 3-month and 1-year windows fill in as snapshots build up.
- Why the 1-month column is empty now (1 Jan 2027): no public source gives a land price from one month ago for MH or MP. MagicBricks and NHB RESIDEX publish once a quarter. Gmore shows only its latest month (October 2026) and keeps no past months. Bank auction sites list live auctions only. The Internet Archive has no copies of these price pages for the last month. Our snapshots start 2026-12-31, so 1-month values start on 2027-01-30.
- MagicBricks plot rates are quarterly, so they show 1 year, 3 months and now, but no 1-month value.
- MagicBricks rows are per city (not per state). Each row shows how many localities it used, for example `City median of 4 localities (out of 15 checked)`.

## Daily snapshot job

The snapshot date is the UTC date of the scrape. A second run on the same day replaces that day's snapshot.

**1. Built into the server.** While `npm start` runs, the server saves a snapshot each day at 06:00 local time. If you start the server on a day that has no snapshot yet, it saves one at once. Change the time with `SNAPSHOT_TIME`:

```bash
SNAPSHOT_TIME=21:30 npm start   # save at 21:30 local time each day
```

`curl http://127.0.0.1:3000/api/status` shows `snapshotTime`, `nextSnapshotAt` and the list of snapshot dates.

**2. One snapshot by hand.** Run this to save today's snapshot now and exit (about 1 minute):

```bash
npm run snapshot
```

**3. Cron, when the server is not running.** Find the Node path with `which node`, then add this line with `crontab -e` (06:00 each day):

```cron
0 6 * * * cd /path/to/land-deal-radar && /usr/local/bin/node server.js --scrape-only >> data/snapshot.log 2>&1
```

On macOS you can use launchd instead. Save this as `~/Library/LaunchAgents/com.landdealradar.snapshot.plist`, set the real Node path and project folder, then run `launchctl load ~/Library/LaunchAgents/com.landdealradar.snapshot.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.landdealradar.snapshot</string>
  <key>ProgramArguments</key><array>
    <string>/usr/local/bin/node</string><string>server.js</string><string>--scrape-only</string>
  </array>
  <key>WorkingDirectory</key><string>/path/to/land-deal-radar</string>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>6</integer><key>Minute</key><integer>0</integer></dict>
  <key>StandardOutPath</key><string>/path/to/land-deal-radar/data/snapshot.log</string>
  <key>StandardErrorPath</key><string>/path/to/land-deal-radar/data/snapshot.log</string>
</dict></plist>
```

Cron and launchd use machine local time. Do not run the server job and a cron job on the same day if you want to avoid two scrapes; the day's snapshot is the same either way.

## Files

- `server.js` — bank-auction scraper, scoring, API (`/api/deals`, `/api/trend`, `/api/refresh`, `/api/status`) and page server
- `govt-auctions.js` — MHADA e-auction and MSTC scrapers
- `market-prices.js` — MagicBricks and Gmore price scrapers
- `price-history.js` — daily snapshots, snapshot schedule and the price history table
- `public/` — single page UI
- `data/` — local cache (created by the scrape, not tracked in git)
- `bank-auction-land-checklist.md`, `plot-due-diligence-sheet.md` — checklists to use before bidding

## Government auction limits

- [eauction.gov.in](https://eauction.gov.in/) (NIC) lists `Land/Building` auctions for Govt of Maharashtra. Its search needs a captcha, so the site cannot read it automatically. Use it as a check link.
- [mptenders.gov.in](https://mptenders.gov.in/) lists Madhya Pradesh collector and municipal plot auctions under `Sale of Properties`. Its list needs a login.
- [MSTC](https://www.mstcecommerce.com/auctionhome/propsearch/property_search.jsp) property search needs a captcha. Only its public upcoming table is read.
- MHADA list gives no price. Open the board notice for base price, EMD and rules.
- On 1 Jan 2027, all MHADA board lists held past auctions only. Those cards carry a `Bid date passed` chip. The scraper shows new ones as open when MHADA posts them.

## Note

Every listing can change or be withdrawn. Verify the title, land record, zoning and acquisition notice, and the bank's sale notice, before you pay any EMD.
