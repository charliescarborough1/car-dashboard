# Car Dashboard web app

Open the owner-only Apps Script web app URL ending in `/exec` while signed in as the deploying Google account. The page reads the same data as the Car Dashboard spreadsheet. Use **Vehicle** and **Date range** to explore it. Within each chart, select a series to show or hide it. Hover, tap, or focus the plot and use the arrow keys to read an individual timestamp.

**Refresh now** runs the collector. **Analyze a moment** uses the time entered in the device’s local time zone, saves the result to Trouble codes, and updates the timeline. Displayed telemetry timestamps use the spreadsheet’s time zone, America/New_York. A missing reading appears as a dash or a no-data message. The tire diagram compares each wheel with its axle’s placard.

## Local preview

From the project root, build and open the synthetic preview.

```sh
node tools/preview/build.js
open tools/preview/index.html
```

The builder uses the shared harness’s synthetic telemetry. The preview replaces `google.script.run` with a local mock, including the Refresh and Analyze actions. Use the same page at 390 px and desktop widths, and use the theme button to switch between dark and light. Append `?state=empty` to the local URL for empty data, `?state=error` for a first-load failure that responds to **Retry**, or `?state=loading` for a longer skeleton display.

Run `node tools/preview/check-layout.js` to check the rendered preview at 360 and 390 CSS pixels. It checks that controls and cards fit, the fuel and tire panels stack, and all six charts match their containers. The check uses a local Chrome installation. Set `CHROME_BIN` if Chrome lives at a custom path.

## Deployment

Deploy the bound project as a **Web app**, execute as the user deploying it, and limit access to **Only myself**. Authorize the deployment from that account. After pushing, open the spreadsheet and run **Car Dashboard → Run collect now** once to authorize the new Sheets scope and save the bound spreadsheet ID in `CAR_DASHBOARD_SHEET_ID`. The shared spreadsheet accessor uses this ID during web executions, when Apps Script has no active spreadsheet. The manifest needs the `https://www.googleapis.com/auth/spreadsheets` scope for `SpreadsheetApp.openById`. After updating the deployed version, open its `/exec` URL to try a read, a refresh, and a moment analysis. [Container-bound Apps Script](https://developers.google.com/apps-script/guides/bound#special_methods), [SpreadsheetApp.openById](https://developers.google.com/apps-script/reference/spreadsheet/spreadsheet-app#openById(String))

## Data API

The page makes asynchronous HtmlService calls through `google.script.run`. CSS, icons, charts, and client code ship with the page. [Apps Script client API](https://developers.google.com/apps-script/guides/html/reference/run)

| Function | Input | Result |
| --- | --- | --- |
| `doGet(e)` | Apps Script request | Dashboard page with a mobile viewport and Apps Script’s default framing |
| `getDashboardData(opts)` | `{range, car}`, where range is 7, 30, 90, or `all` and car is `all`, `fusion`, or `hrv` | Snapshot described below. Defaults to both cars and 30 days |
| `refreshNow()` | None | `{ok, message}` after calling `collect()` |
| `analyzeMomentFromUi(carKey, iso)` | Car key and a past UTC ISO timestamp | `{ok, message}` after calling `analyzeMoment()` |

- `meta` contains the effective filters, time zone, latest update, snapshot time, staleness threshold, and chart references.
- `vehicles` contains the selected cars’ display names, colors, tank estimates, and front and rear placards. `status` holds the current readings and flags, independent of the date filter.
- `history` rows are `[ISO hour, car key, fuel %, FL psi, FR psi, RL psi, RR psi]`. Long views group by time bucket for each car. Each bucket carries its latest fuel reading and each wheel’s average pressure. A car contributes at most 750 points.
- `daily` rows are `[ISO date, car key, miles, average 12V, peak coolant °F, estimated MPG]`. The day filter follows the spreadsheet’s local date. Hourly and trouble-code filters use rolling 24-hour windows.
- `trouble` contains up to 40 matching events with their conditions. `health` contains up to 40 matching health checks. `p2196Note` is present with the Fusion.
- `lastRun` is the latest relevant Log row. `errors` contains up to eight recent errors or skipped runs. These operational records are independent of the date filter.
- Dates serialize as ISO strings. Numeric values use US units and missing readings return `null`. Data is projected from named columns, with secret redaction on free-text fields.
