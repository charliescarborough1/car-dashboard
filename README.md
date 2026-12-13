# Car Dashboard

Google Sheets + Google Apps Script telemetry dashboard for two DIMO-connected vehicles. Pulls telemetry on a timer directly from the DIMO APIs into a bound Google Sheet, builds native Sheets charts, logs trouble-code context, runs daily health checks, and serves a mobile-friendly Apps Script web app.

## Security & Privacy Guarantees

- **Read-only:** Only calls DIMO authentication, token exchange, Telemetry GraphQL, and public Identity GraphQL endpoints. Never calls any command or vehicle-control endpoint.
- **No location data:** Requests only privilege `1` (all-time, non-location telemetry). Never requests location privileges or `currentLocation*` signals.
- **Secrets stay in Script Properties:** Your DIMO developer private key lives only in the `DIMO_API_KEY` Apps Script Script Property and is never committed, logged, or written to the Sheet.
- **Real vehicle IDs stay local:** Your DIMO client ID, vehicle token IDs, and vehicle notes live in `src/Local.gs` (gitignored).

## Setup

1. **Install dependencies** (for running tests locally):
   ```sh
   npm install
   ```

2. **Configure local vehicle IDs:**
   Copy the template to `src/Local.gs` and fill in your DIMO developer `clientId`, vehicle `tokenId`s, and labels:
   ```sh
   cp config/Local.example.gs src/Local.gs
   ```
   `src/Local.gs` is gitignored so your vehicle IDs stay local while `clasp push` uploads it to Apps Script.

3. **Create and push the Apps Script project:**
   Create a Google Sheet (or bind to an existing one) with `clasp`:
   ```sh
   npx clasp login
   npx clasp create-script --type sheets --title "Car Dashboard" --rootDir src
   npx clasp push
   ```
   (Or copy all `.gs`, `.html`, and `appsscript.json` files from `src/` into **Extensions → Apps Script** in your Google Sheet.)

4. **Set your API key in Apps Script:**
   In the Apps Script editor, open **Project Settings → Script Properties**, add:
   - Property: `DIMO_API_KEY`
   - Value: your DIMO developer license private key

5. **Run `setup()`:**
   From the **Car Dashboard → Setup** menu in the Sheet (or run `setup` from the Apps Script editor) to create tabs, install time-driven triggers (`collect` every 30 min, `dailyHealth` daily, `backfillStep` every 5 min until complete), run the initial collection, and start the historical backfill.

6. **Optional — Web App & Dashboard:**
   - Run **Car Dashboard → Build dashboard** to create the native Google Sheets charts.
   - Deploy as a **Web app** (**Execute as: Me**, **Who has access: Only myself**); see [docs/WEBAPP.md](docs/WEBAPP.md) for details and the local synthetic preview (`node tools/preview/build.js`).

## Running Tests

Tests run locally in Node (`node:test`) against an isolated Apps Script VM harness and DIMO simulator using dummy IDs (`1001`, `1002`) and synthetic telemetry—no `src/Local.gs` or DIMO API key required:

```sh
npm test
```
# car-dashboard
