'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createEnv } = require('./harness');

const files = ['Config.gs', 'Sheets.gs', 'Dashboard.gs'].map((file) => path.join(__dirname, '../src', file));
const now = '2026-12-13T15:00:00Z';
const helper = 'Dashboard chart data';

function setupDashboard(seed = true) {
  const env = createEnv({ files, now });
  if (seed) {
    env.call('ensureTabs_');
    env.eval(`
      upsertRows_('Status', ['Car'], [
        { Car: 'HR-V', 'Last seen': new Date('2026-12-10T12:00:00Z'), 'Data age (h)': 75,
          'Fuel %': 0, '12V (V)': 11.9, 'Flags': 'No data; low 12V; low fuel', 'Updated at': new Date() },
        { Car: 'Fusion', 'Last seen': new Date(), 'Data age (h)': 0, 'Fuel %': 58, '12V (V)': 12.8,
          'Coolant (°F)': 185, 'Tire FL (psi)': 36, 'Tire FR (psi)': 37, 'Tire RL (psi)': 34,
          'Tire RR (psi)': 35, 'Last DTC': 'P2196', 'DTC active?': 'Y', 'MIL distance (mi)': 1,
          'Flags': 'Diagnostic trouble code reported in the last 48h: P2196.', 'Updated at': new Date() },
      ]);
      appendRows_('History', [
        { Hour: new Date('2026-12-13T12:00:00Z'), Car: 'Fusion', 'Fuel % (last)': 58,
          'Speed max (mph)': 70, 'Tire FL (psi)': 36, 'Tire FR (psi)': 37,
          'Tire RL (psi)': 34, 'Tire RR (psi)': 35 },
        { Hour: new Date('2026-12-13T13:00:00Z'), Car: 'Fusion', 'Fuel % (last)': 57, 'Speed max (mph)': 68 },
        { Hour: new Date('2026-12-13T12:00:00Z'), Car: 'HR-V', 'Fuel % (last)': 0, 'Speed max (mph)': 18 },
      ]);
      appendRows_('Daily', [
        { Date: new Date('2026-12-13T05:00:00Z'), Car: 'Fusion', 'Miles driven': 84.5, 'Fill-up detected': 'Y',
          'Est MPG': 27.5, '12V avg (V)': 12.6, 'Coolant peak (°F)': 185 },
        { Date: new Date('2026-12-13T05:00:00Z'), Car: 'HR-V', 'Miles driven': 2.8,
          '12V avg (V)': 12.1, 'Coolant peak (°F)': 173 },
      ]);
      appendRows_('Trouble codes', [
        { Car: 'Fusion', Code: 'P2196', 'Reported at': new Date('2026-12-13T12:36:00Z'),
          'Fuel %': 58, 'Max mph in 20 min before': 70, Source: 'live' },
        { Car: 'Fusion', Code: 'P2196', 'Reported at': new Date('2026-04-15T14:20:00Z'), Source: 'migrated' },
      ]);
    `);
  }
  return env;
}

test('buildDashboard stacks seven native charts with stable sources and car colors', () => {
  const env = setupDashboard();
  env.call('buildDashboard');
  const [fusion, hrv] = JSON.parse(env.eval('JSON.stringify(VEHICLES.map(car => car.color))'));
  const grey = '#64748B';
  const charts = env.charts('Dashboard');
  const data = env.sheet(helper);
  assert.equal(charts.length, 7);
  assert.equal(env.eval("sheet_('Dashboard chart data').isSheetHidden()"), true);
  assert.deepEqual(charts.map((chart) => chart.type), ['LINE', 'COLUMN', 'LINE', 'LINE', 'LINE', 'SCATTER', 'LINE']);
  assert.deepEqual(charts.map((chart) => chart.sheetRanges[0]), [
    `'${helper}'!A1:C${data.maxRows()}`,
    `'${helper}'!D1:F1000`,
    `'${helper}'!G1:J1000`,
    `'${helper}'!K1:N1000`,
    `'${helper}'!O1:Z${data.maxRows()}`,
    `'${helper}'!AA1:AC1000`,
    `'${helper}'!AD1:AH12`,
  ]);
  assert.deepEqual(charts.map((chart) => chart.options.colors), [
    [fusion, hrv], [fusion, hrv], [fusion, hrv, grey], [fusion, hrv, grey],
    [fusion, fusion, fusion, fusion, hrv, hrv, hrv, hrv, grey, grey, grey],
    [fusion, hrv], [fusion, fusion, hrv, hrv],
  ]);
  assert.deepEqual(charts.map((chart) => chart.position.anchorRow), [27, 43, 59, 75, 91, 107, 136]);
  assert.ok(charts.every((chart) => chart.options.width === 600 && chart.numHeaders === 1 &&
    chart.hiddenDimensionStrategy === 'SHOW_BOTH' && chart.position.anchorColumn === 1));
  for (const index of [2, 3, 4]) {
    const references = Object.values(charts[index].options.series).filter((series) => series.color === grey);
    assert.ok(references.length > 0 && references.every((series) => series.lineDashStyle.length > 1));
  }
  assert.deepEqual(Object.values(charts[6].options.series).map((series) => series.targetAxisIndex), [0, 1, 0, 1]);
  assert.deepEqual(data.headers().slice(23, 26), ['Fusion placard 37', 'HR-V front 32', 'HR-V rear 30']);
});

test('buildDashboard wires date selection, signal blanks, reference values, and the latest trouble-code window', () => {
  const env = setupDashboard();
  env.call('buildDashboard');
  const dashboard = env.sheet('Dashboard');
  const data = env.sheet(helper);
  assert.equal(String(dashboard.cell('B6').value), '30');
  assert.deepEqual(dashboard.cell('B6').validation.values[0], ['7', '30', '90', 'All']);
  assert.equal(dashboard.cell('B6').validation.allowInvalid, false);
  const fields = [
    ['A2', /'History'!E2:E/], ['D2', /'Daily'!C2:C/], ['G2', /'Daily'!I2:I/],
    ['K2', /'Daily'!H2:H/], ['O2', /'History'!S2:S/], ['AA2', /'Daily'!G2:G/],
  ];
  for (const [cell, field] of fields) {
    const formula = data.cell(cell).formula;
    assert.match(formula, field);
    assert.match(formula, /QUERY\(FILTER\(points,ISNUMBER\(times\)/);
    assert.match(formula, /TO_TEXT\('Dashboard'!\$B\$6\)="All"/);
    assert.match(formula, /TODAY\(\)-IFERROR\(VALUE\('Dashboard'!\$B\$6\),30\)\+1/);
    assert.match(formula, /IF\(grouped=-1E99,"",grouped\)/);
  }
  assert.match(data.cell('G2').formula, />0,12\.3,\)/);
  assert.match(data.cell('K2').formula, />0,176,\)/);
  assert.match(data.cell('O2').formula, />0,37,\).*?>0,32,\).*?>0,30,\)/);
  assert.match(dashboard.cell('A125').formula, /SORT\(FILTER\(HSTACK\('Trouble codes'!C2:C,'Trouble codes'!A2:A/);
  assert.match(dashboard.cell('A125').formula, /,1,FALSE\),8,6\)/);
  assert.match(dashboard.cell('A134').formula, /'Dashboard chart data'!AD2:AD12/);
  const window = data.cell('AD2').formula;
  assert.match(window, /'History'!E2:E.*'History'!G2:G/);
  assert.match(window, /'History'!B2:B='Dashboard'!\$B\$125/);
  assert.match(window, /FLOOR\('Dashboard'!\$A\$125,1\/24\)-2\/24/);
  assert.match(window, /FLOOR\('Dashboard'!\$A\$125,1\/24\)\+2\/24/);
});

test('buildDashboard provides status cards, live age and empty states, and the P2196 note', () => {
  const env = setupDashboard(false);
  env.call('buildDashboard');
  const dashboard = env.sheet('Dashboard');
  assert.equal(dashboard.cell('A8').value, 'Fusion');
  assert.equal(dashboard.cell('D8').value, 'HR-V');
  assert.match(dashboard.cell('B11').formula, /XLOOKUP\(\$A\$8,'Status'!A2:A,ARRAYFORMULA\(IF\(ISBLANK\('Status'!G2:G\)/);
  assert.match(dashboard.cell('E11').formula, /XLOOKUP\(\$D\$8,'Status'!A2:A/);
  assert.match(dashboard.cell('E14').formula, /COUNT\(tires\).*"No data"/);
  assert.match(dashboard.cell('B10').formula, /NOW\(\)-\$B\$9/);
  assert.match(dashboard.cell('A18').formula, /'Status'!U2:U.*"No telemetry yet"/);
  assert.match(dashboard.cell('B3').formula, /MAX\('Status'!V2:V\)/);
  assert.match(dashboard.cell('A4').formula, /COUNT\('Status'!C2:C\)=0,"No telemetry yet"/);
  assert.match(dashboard.cell('A4').formula, /NOW\(\)-MAX\('Status'!C2:C\)\)\*24>48/);
  assert.equal(dashboard.cell('A21').value, env.eval('P2196_NOTE'));
  assert.match(dashboard.cell('A133').formula, /No trouble codes recorded/);

  const red = dashboard.conditionalFormats().filter((rule) => rule.background === '#FEE2E2');
  const amber = dashboard.conditionalFormats().filter((rule) => rule.background === '#FEF3C7');
  assert.deepEqual(red.flatMap((rule) => rule.ranges), ['A9:C18', 'D9:F18']);
  assert.deepEqual(amber.flatMap((rule) => rule.ranges), ['A4:F4', 'A9:C18', 'D9:F18']);
  assert.match(red[0].values[0], /\$B\$10\)>48.*\$B\$16.*\$B\$17/);
  assert.match(amber[1].values[0], /\$B\$11<15.*\$B\$12<12.*12.*coolant.*tire.*fuel/);
});

test('buildDashboard preserves the dropdown, unrelated cells, charts and formatting on repeat builds', () => {
  const env = setupDashboard();
  env.call('buildDashboard');
  const builtIds = env.charts('Dashboard').map((chart) => chart.id);
  env.eval(`{
    const dash = sheet_('Dashboard');
    dash.getRange('B6').setValue(90);
    dash.getRange('G10').setValue('Owner note');
    dash.getRange('A152').setValue(14);
    sheet_('Status').getRange('G2').setNumberFormat('0.000');
    dash.insertChart(dash.newChart().asLineChart().addRange(dash.getRange('A152'))
      .setPosition(153, 1, 0, 0).setOption('title', 'My chart').build());
    dash.insertChart(dash.newChart().asLineChart().addRange(sheet_('Dashboard chart data').getRange('A1:C80'))
      .setPosition(170, 1, 0, 0).setOption('title', 'My fuel chart').build());
    dash.setConditionalFormatRules(dash.getConditionalFormatRules().concat(
      SpreadsheetApp.newConditionalFormatRule().whenTextContains('Owner').setBackground('#ABCDEF')
        .setRanges([dash.getRange('G10')]).build()
    ));
  }`);
  env.call('buildDashboard');

  const dashboard = env.sheet('Dashboard');
  assert.deepEqual(env.charts('Dashboard').slice(0, 7).map((chart) => chart.id), builtIds);
  assert.deepEqual(env.charts('Dashboard').slice(7).map((chart) => chart.options.title), ['My chart', 'My fuel chart']);
  assert.equal(dashboard.cell('G10').value, 'Owner note');
  assert.equal(dashboard.cell('A152').value, 14);
  assert.equal(dashboard.cell('B6').value, 90);
  assert.equal(env.sheet('Status').numberFormat('G2'), '0.000');
  assert.equal(dashboard.conditionalFormats().length, 6);
  assert.deepEqual(dashboard.conditionalFormats().find((rule) => rule.background === '#ABCDEF').ranges, ['G10']);
});
