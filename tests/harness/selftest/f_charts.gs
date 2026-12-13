/** Harness self-test: embedded chart builder + conditional formats. */
function buildCharts() {
  const ss = SpreadsheetApp.getActive();
  const data = ss.insertSheet('History');
  data.getRange(1, 1, 3, 2).setValues([['Hour', 'Speed'], [new Date(), 10], [new Date(), 20]]);
  const dash = ss.insertSheet('Dashboard');
  dash.insertChart(dash.newChart().asLineChart()
    .addRange(data.getRange('A1:B3')).setNumHeaders(1)
    .setMergeStrategy(Charts.ChartMergeStrategy.MERGE_COLUMNS)
    .setTransposeRowsAndColumns(false)
    .setOption('title', 'Speed').setOption('series', { 0: { color: '#2563EB' } })
    .setPosition(2, 1, 0, 0).build());
  dash.insertChart(dash.newChart().setChartType(Charts.ChartType.COLUMN).addRange(data.getRange(1, 2, 3, 1)).setPosition(20, 1, 0, 0).build());
  dash.removeChart(dash.getCharts()[1]);
  const first = dash.getCharts()[0];
  dash.updateChart(first.modify().setOption('title', 'Speed (mph)').build());
  const rule = SpreadsheetApp.newConditionalFormatRule().whenNumberLessThan(30)
    .setBackground('#FDE68A').setFontColor('#92400E').setRanges([data.getRange('B2:B')]).build();
  data.setConditionalFormatRules([rule]);
  return { charts: dash.getCharts().length, rules: data.getConditionalFormatRules().length, title: dash.getCharts()[0].getOptions().get('title') };
}
