# Apps Script test harness

Runs the project's `.gs` files in one `node:vm` context. The context has fakes for SpreadsheetApp, Charts, UrlFetchApp, PropertiesService, CacheService, LockService, MailApp, Utilities, Session, ScriptApp, Logger and console. A DIMO simulator sits behind UrlFetchApp. The API is in `docs/CONTRACT.md` §6. Only Node built-ins are used.

```js
const { createEnv, randomTestKey } = require('./harness');      // from tests/*.test.js
const { makeDataset } = require('./fixtures/datasets');

const env = createEnv({
  now: '2026-12-13T15:00:00Z',                    // fake clock (default)
  properties: { DIMO_API_KEY: randomTestKey() },  // throwaway key, never a real one
  // files: [...paths],    default: src/Crypto.gs first, then every other src/*.gs alphabetically
  // datasets: 'default',  or {1001: makeDataset({available, samples}), ...}
});

env.call('setup');                         // one "execution": locks are released at the end
env.call('collect');
assert.equal(env.sheet('History').rows().length > 0, true);
assert.deepEqual(env.violations, []);      // no location, command or privilege≠[1] requests
env.advance(30 * 60 * 1000);               // move the fake clock (newer samples become visible)
env.fire('collect');                       // run a trigger handler with a trigger event object
```

## What you get back

| Member | What it is |
|---|---|
| `call(name, ...args)` / `eval(code)` | Run in the VM. Plain data comes back as host copies (Dates as host `Date`). `callRaw` and `evalRaw` return the VM value untouched. |
| `sheet(name)` | `.rows()` (objects keyed by the row-1 headers; fully blank rows skipped), `.values()` (2D, header row included), `.headers()`, `.formulas()`, `.cell('B2')` (value, formula, format, note, validation, display), `.numberFormat('A2')`, `.frozenRows()`, `.hiddenColumns()`, `.charts()`, `.conditionalFormats()`, `.maxRows()`, `.sheet` (the fake itself) |
| `sheetNames()`, `charts(name)` | Tab order, and the recorded charts `[{type, ranges, sheetRanges, options, position, numHeaders, mergeStrategy, transpose}]` |
| `fetchLog` | `[{url, method, contentType, headers, payload, payloadObject, form, json, response:{code, body, headers}, via}]`. `requests(substr)` filters it. |
| `mail`, `toasts`, `ui.alerts`, `ui.prompts`, `menus()` | What the script sent or showed. Queue dialog answers with `env.ui.promptResponses.push({text, button:'OK'})` and `env.ui.alertResponses.push('NO')`. Set `ui.available = false` to make `getUi()` throw, as it does in triggers. |
| `triggers()`, `props()`, `setProps()`, `cache()`, `logs`, `warnings`, `sleeps`, `timeouts`, `lockEvents` | State snapshots and records |
| `advance(ms)`, `setNow(iso)`, `now` | The fake clock. `Utilities.sleep` and busy `tryLock(ms)` advance it too. |
| `holdLock()` | Another execution holds the script lock. It returns a release function. |
| `http.route(matcher, responder)`, `http.failNext(urlSubstr, code, times[, body])`, `http.latencyMs` | Overrides, injected failures, and per-fetch latency on the fake clock |
| `dimo` | `.dataset(id)`, `.setDataset`, `.setUnavailable(id, true)` (telemetry 500s for that car), `.setShared(id, false)` (exchange 403, no SACD), `.setIdentity`, `.issueDevJwt()`, `.issueVehicleJwt(id)`, `.tokens()`, `.queries`, `.latest(id)`, `.series(id, from, to, interval, fields)` (the simulator's own answer, for expected values), `.jwtFailure = '401'` |

## Behaviour that mirrors real Apps Script (and catches real bugs)

- The global scope is shared. Top-level `const`, `let` and `class` in one file are visible to the others but aren't properties of `globalThis`. `loadOrder: 'reverse'` checks that no file reads another file's constants at load time.
- There is no `require`, `process`, `crypto`, `TextEncoder`, `fetch` or `setTimeout` in the VM. Errors thrown by the fakes are VM-realm `Error`s.
- `getRange` beyond `getMaxRows()`/`getMaxColumns()` throws *"The coordinates of the range are outside the dimensions of the sheet."* Grow the sheet with `insertRowsAfter` (new rows inherit the formats of the row above) or `appendRow`. Pass `sheets: {autoGrow: true}` to relax this.
- `setValues`, `setFormulas` and similar methods check dimensions and throw the real messages. Formulas are stored but never evaluated, so `getValues()` returns `''` for them. Dates round-trip as `Date`. Numeric strings are stored as numbers unless the format is `'@'` or the text starts with `'`. A string starting with `=` becomes a formula. You can't delete every non-frozen row or the last sheet. `insertSheet(name)` inserts after the active sheet.
- `muteHttpExceptions` is respected: without it, a status of 400 or more throws *"Request failed for <origin> returned code N…"*. Object payloads are form-encoded the way Java's URLEncoder does it (a space becomes `+`).
- Triggers: `everyMinutes` accepts only 1, 5, 10, 15 or 30, and `everyHours` only 1, 2, 4, 6, 8 or 12. `atHour` needs `everyDays` or `everyWeeks`. There's a limit of 20 triggers.
- An execution that runs past 6 minutes on the fake clock throws *"Exceeded maximum execution time"*. Change the limit with `maxRuntimeMs`, or set it to 0 to turn it off.
- Script Property values are capped at 9 KB and cache values at 100 KB. The cache TTL is capped at 6 h and expires on the fake clock. The mail quota is 100 a day.
- Any method a fake doesn't implement throws `Fake <Service>.<method> not implemented`.

## DIMO simulator

| Route | Behaviour |
|---|---|
| `POST auth.dimo.zone/auth/web3/generate_challenge` | Form body; validates `client_id`, `domain`, `scope` (`openid email`), `response_type` (`code`) and `address` (which must equal `client_id`). Returns `{challenge, state}`. |
| `POST …/submit_challenge` | Validates the one-time `state` (5 min), a signature matching `0x`+130 hex and `grant_type=authorization_code`. Returns `{access_token}`, a JWT with exp = now + 1 h. Pass `dimo: {verifySignature(challenge, sig, address)}` to check signatures for real. |
| `POST token-exchange-api…/v1/tokens/exchange` | Needs `Bearer <dev JWT>` and JSON that is exactly `{nftContractAddress, privileges, tokenId:<number>}`. Returns `{token}` (exp = now + 10 min, bound to the tokenId). Privileges other than `[1]` give a violation and a 403. |
| `POST telemetry-api…/query` | `availableSignals`, `signalsLatest { lastSeen <sig>{timestamp value} }` and `signals(from,to,interval){ timestamp <alias>: <sig>(agg: X) }`. Samples newer than the clock are invisible. Buckets start at `from` and only non-empty ones are returned. A signal missing from `available`, a bad aggregation, or a missing, expired or wrong-car JWT gives `{errors}` with HTTP 200. |
| `POST identity-api…/query` | `vehicle(tokenId){ definition{make model year} sacds(first:N){nodes{grantee permissions}} … }` |
| anything mentioning `location`, a command/control path, a GraphQL mutation, or any unrouted URL | Recorded in `env.violations`; returns 404 |

Default datasets are in `tests/fixtures/datasets.js`: the primary vehicle (1001) and the secondary vehicle (1002), 2026-09-01 → 2026-12-13T14:30Z. A custom fixture is `makeDataset({available, samples:[{ts, <signal>: value}]})`.
