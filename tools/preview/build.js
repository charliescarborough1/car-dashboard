'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createEnv } = require('../../tests/harness');
const { defaultDatasets, END_ISO } = require('../../tests/fixtures/datasets');

const src = path.resolve(__dirname, '../../src');
const now = '2026-12-13T15:00:00Z';
const hourMs = 3600000;
const datasets = defaultDatasets();
const env = createEnv({
  now,
  datasets: {},
  files: ['Config', 'Sheets', 'Health', 'Derive', 'Collect', 'WebApp'].map((file) => path.join(src, file + '.gs')),
});

env.call('ensureTabs_');
const cars = env.eval('VEHICLES.slice()');
const tabs = { status: 'Status', history: 'History', daily: 'Daily', trouble: 'Trouble codes', health: 'Health log', log: 'Log' };

for (const car of cars) {
  const dataset = datasets[car.tokenId];
  const rows = new Map();
  const latest = {};
  for (const sample of dataset.samples) {
    const hour = Math.floor(Date.parse(sample.ts) / hourMs) * hourMs;
    if (Date.parse(sample.ts) > Date.parse('2026-09-01T00:00:00Z')) {
      if (!rows.has(hour)) rows.set(hour, []);
      rows.get(hour).push(sample);
    }
    for (const signal of dataset.available) {
      if (sample[signal] !== undefined) latest[signal] = { value: sample[signal], timestamp: sample.ts };
    }
  }

  const fields = env.call('historyFields_', dataset.available);
  const aggregates = {
    LAST: (values) => values.at(-1),
    AVG: (values) => values.reduce((sum, v) => sum + v, 0) / values.length,
    MAX: (values) => Math.max(...values),
    MIN: (values) => Math.min(...values),
  };
  const hourly = Array.from(rows, ([ts, samples]) => {
    const bucket = { ts: new Date(ts) };
    for (const field of fields) {
      const values = samples.map((sample) => sample[field.signal]).filter(Number.isFinite);
      if (values.length) bucket[field.alias] = aggregates[field.agg](values);
    }
    return bucket;
  });
  const history = env.call('seriesToHistoryRows_', car, hourly, null);
  const daily = env.call('dailyRowsFromHistory_', car, history);
  env.call('appendRows_', tabs.history, history);
  env.call('appendRows_', tabs.daily, daily);
  const latestDay = daily.at(-1);
  const lastSeen = car.key === 'hrv' ? '2026-12-10T14:30:00Z' : END_ISO;
  const status = env.call('statusRow_', car, { lastSeen, values: latest }, { now: new Date(now) });
  if (car.key === 'hrv') status.Flags = 'No data for 72.5 h; readings may be stale.';
  else {
    status['Tire FL (psi)'] = 31.8;
    status.Flags = 'Tire FL at 31.8 psi is more than 4 psi below the 37 psi placard.';
  }
  env.call('appendRows_', tabs.status, [status]);

  const checks = daily.slice(-7).reverse().map((day, index) => ({
    Car: car.name, Date: day.Date, Source: 'live', '12V 24h avg': day['12V avg (V)'],
    'Coolant 24h max (°F)': day['Coolant peak (°F)'], 'Min tire (psi)': day['Min tire (psi)'],
    'Fuel %': latestDay ? status['Fuel %'] : null, Flags: index === 0 ? status.Flags : '',
  }));
  env.call('appendRows_', tabs.health, checks);
}

env.call('appendRows_', tabs.trouble, [
  { Car: 'Fusion', Code: 'P2196', 'Reported at': new Date('2026-12-09T23:47:00Z'), 'Engine run (min)': 23.8,
    'Outside (°F)': 48, 'Coolant (°F)': 185, 'Fuel %': 58, 'Min since fill-up': 24, Source: 'live',
    'Highway before': '12 min before: 68 mph, 2,120 rpm, 20% throttle\n8 min before: 70 mph, 2,180 rpm, 36% throttle' },
  { Car: 'Fusion', Code: 'P2196', 'Reported at': new Date('2026-04-15T14:20:00Z'), 'Engine run (min)': 23.8,
    'Outside (°F)': 48, 'Coolant (°F)': 185, 'Fuel %': 58, 'Min since fill-up': 24, Source: 'migrated' },
]);
env.call('appendRows_', tabs.log, [
  { Time: new Date(now), Function: 'collect', Car: 'Fusion', Result: 'ok', Message: 'Telemetry updated.' },
  { Time: new Date('2026-12-10T15:00:00Z'), Function: 'collect', Car: 'HR-V', Result: 'error',
    Message: 'The sample vehicle did not respond.' },
]);

const ranges = ['7', '30', '90', 'all'];
const data = Object.fromEntries(ranges.map((range) => [range, env.call('getDashboardData', { range, car: 'all' })]));
const safeJson = JSON.stringify(data).replace(/</g, '\\u003c');
const mock = fs.readFileSync(path.join(__dirname, 'mock.js'), 'utf8');
const html = fs.readFileSync(path.join(src, 'Index.html'), 'utf8')
  .replace("<meta charset=\"utf-8\">", '<meta charset="utf-8"><title>Car Dashboard preview</title>')
  .replace(/<\?!= webInclude_\('([A-Za-z]+)'\); \?>/g, (_, name) => fs.readFileSync(path.join(src, name + '.html'), 'utf8'))
  .replace('<script>\nconst DashboardCharts', () => '<script>\nconst fixtureData = ' + safeJson + ';\n' + mock +
    '\n</script>\n<script>\nconst DashboardCharts');
fs.writeFileSync(path.join(__dirname, 'index.html'), html);
console.log('Open tools/preview/index.html in a browser.');
