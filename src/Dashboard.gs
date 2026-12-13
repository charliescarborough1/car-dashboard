/** Builds the Dashboard tab and its formula-backed chart sources. */
function buildDashboard() {
  return withScriptLock_('buildDashboard', function () {
    const dashboard = sheet_(TABS.DASHBOARD.name);
    const data = sheet_('Dashboard chart data');
    const status = dashSource_(TABS.STATUS);
    const history = dashSource_(TABS.HISTORY);
    const daily = dashSource_(TABS.DAILY);
    const trouble = dashSource_(TABS.TROUBLE);

    shEnsureSize_(dashboard, 151, 6);
    dashBuildCards_(dashboard, status);

    const charts = dashChartSpecs_(history, daily);
    const maxColumns = charts.reduce(function (sum, chart) { return sum + chart.headers.length; }, 0);
    const maxRows = Math.max.apply(null, charts.map(function (chart) { return chart.rows; }));
    shEnsureSize_(data, maxRows, maxColumns);

    const previousCharts = dashboard.getCharts();
    let col = 1;
    charts.forEach(function (chart, index) {
      data.getRange(1, col, 1, chart.headers.length).setValues([chart.headers]);
      data.getRange(2, col).setFormula(chart.formula);
      data.getRange(2, col, chart.rows - 1, 1).setNumberFormat(chart.dateFormat);
      const source = data.getRange(1, col, chart.rows, chart.headers.length);
      const row = index === 6 ? 136 : 27 + index * 16;
      if (index === 6) {
        const eventHours = data.getRange(2, col, chart.rows - 1, 1).getA1Notation();
        dashBuildTimeline_(dashboard, trouble, "'" + data.getName() + "'!" + eventHours);
      }
      // Match the title and its reserved source block so custom charts can reuse the data.
      const previous = previousCharts.find(function (existing) {
        if (existing.getOptions().get('title') !== chart.title) return false;
        const ranges = existing.getRanges();
        return ranges.length === 1 && ranges[0].getSheet().getSheetId() === data.getSheetId() &&
          ranges[0].getRow() === 1 && ranges[0].getColumn() === col &&
          ranges[0].getNumColumns() === chart.headers.length;
      });
      const makeBuilder = function () { return previous ? previous.modify().clearRanges() : dashboard.newChart(); };
      const embedded = dashBuildChart_(makeBuilder, source, chart, row);
      if (previous) dashboard.updateChart(embedded);
      else dashboard.insertChart(embedded);
      col += chart.headers.length;
    });
    data.hideSheet();
  }, APP.ENTRY_LOCK_WAIT_MS);
}

/** Make open-ended formula references from the actual header positions. */
function dashSource_(tab) {
  const sheet = sheet_(tab.name);
  const readHeaders = function () {
    return sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn())).getValues()[0];
  };
  let headers = readHeaders();
  if (tab.headers.some(function (header) { return !headers.includes(header); })) {
    ensureTabs_();
    headers = readHeaders();
  }
  return {
    rows: sheet.getLastRow(),
    ref: function (header) {
      const column = headers.indexOf(header) + 1;
      const letter = sheet.getRange(1, column).getA1Notation().replace(/1$/, '');
      return "'" + tab.name.replace(/'/g, "''") + "'!" + letter + '2:' + letter;
    },
  };
}

function dashHeading_(sheet, a1, text, background) {
  const range = sheet.getRange(a1).merge().setBackground(background)
    .setFontColor('#FFFFFF').setFontWeight('bold').setVerticalAlignment('middle');
  sheet.getRange(a1.split(':')[0]).setValue(text);
  return range;
}

function dashBuildCards_(sheet, status) {
  sheet.setColumnWidths(1, 6, 100);
  sheet.getRange('A1:F25').setFontFamily('Arial').setFontColor('#182230').setVerticalAlignment('middle');
  dashHeading_(sheet, 'A1:F2', 'Car Dashboard', '#172B45').setFontSize(18);

  const updated = status.ref('Updated at');
  const seen = status.ref('Last seen');
  sheet.getRange('A3').setValue('Last updated').setFontWeight('bold');
  sheet.getRange('B3:F3').merge().setNumberFormat('mmm d, yyyy hh:mm');
  sheet.getRange('B3')
    .setFormula('=IF(COUNT(' + updated + '),MAX(' + updated + '),"No data")');
  sheet.getRange('A4:F4').merge().setWrap(true).setFontWeight('bold');
  sheet.getRange('A4')
    .setFormula('=IF(COUNT(' + seen + ')=0,"No telemetry yet",IF((NOW()-MAX(' + seen +
      '))*24>' + APP.STALE_HOURS + ',"Stale data · no telemetry in over ' + APP.STALE_HOURS + ' hours",""))');

  const periods = ['7', '30', '90', 'All'];
  const periodCell = sheet.getRange('B6');
  sheet.getRange('A6').setValue('Days shown').setFontWeight('bold');
  if (!periods.includes(String(periodCell.getValue()))) periodCell.setValue('30');
  periodCell.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(periods, true)
    .setAllowInvalid(false).setHelpText('Choose how many days to show in the vehicle charts.').build())
    .setBackground('#DBEAFE').setFontWeight('bold').setHorizontalAlignment('center');

  const owner = 'N("Car Dashboard")=0';
  const rules = sheet.getConditionalFormatRules().filter(function (rule) {
    const condition = rule.getBooleanCondition();
    return !condition || !String(condition.getCriteriaValues()[0]).includes(owner);
  });
  const warning = sheet.getRange('A4:F4');
  rules.push(dashRule_(warning, '$A$4<>""', owner, false));

  VEHICLES.forEach(function (car, index) {
    const col = 1 + index * 3;
    const start = index === 0 ? 'A' : 'D';
    const valueCol = index === 0 ? 'B' : 'E';
    const end = index === 0 ? 'C' : 'F';
    dashHeading_(sheet, start + '8:' + end + '8', car.name, car.color).setFontSize(12);
    const card = sheet.getRange(start + '9:' + end + '18').setBackground('#F2F5F9');
    const labels = ['Last seen', 'Data age (h)', 'Fuel (%)', '12V (V)', 'Coolant (°F)',
      'Tires (psi)', 'Last code', 'DTC active?', 'MIL miles'];
    sheet.getRange(9, col, labels.length, 1).setValues(labels.map(function (label) { return [label]; }))
      .setFontWeight('bold');
    const lookup = function (header, fallback) {
      const values = status.ref(header);
      return 'XLOOKUP($' + start + '$8,' + status.ref('Car') + ',ARRAYFORMULA(IF(ISBLANK(' +
        values + '),"",' + values + ')),' + fallback + ')';
    };
    const lastSeen = '$' + valueCol + '$9';
    const tireValues = ['FL', 'FR', 'RL', 'RR'].map(function (side) {
      return lookup('Tire ' + side + ' (psi)', '""');
    });
    const formulas = [
      '=LET(seen,' + lookup('Last seen', '""') + ',IF(AND(ISNUMBER(seen),seen>0),seen,"No data"))',
      '=LET(age,' + lookup('Data age (h)', '""') + ',IF(ISNUMBER(' + lastSeen +
        '),MAX(N(age),(NOW()-' + lastSeen + ')*24),IF(ISNUMBER(age),age,"")))',
      '=' + lookup('Fuel %', '""'),
      '=' + lookup('12V (V)', '""'),
      '=' + lookup('Coolant (°F)', '""'),
      '=LET(tires,HSTACK(' + tireValues.join(',') + '),IF(COUNT(tires),TEXTJOIN(" / ",FALSE,' +
        'ARRAYFORMULA(IF(ISNUMBER(tires),TEXT(tires,"0.0"),"–"))),"No data"))',
      '=' + lookup('Last DTC', '""'),
      '=' + lookup('DTC active?', '""'),
      '=' + lookup('MIL distance (mi)', '""'),
    ];
    const formats = ['mmm d, hh:mm', '0.0', '0', '0.00', '0', null, null, null, '0.0'];
    formulas.forEach(function (formula, i) {
      const row = 9 + i;
      const cell = sheet.getRange(valueCol + row + ':' + end + row).merge();
      sheet.getRange(valueCol + row).setFormula(formula);
      if (formats[i]) cell.setNumberFormat(formats[i]);
    });
    sheet.getRange(start + '18:' + end + '18').merge().setWrap(true);
    sheet.getRange(start + '14').setNote('Wheel order: front left, front right, rear left, rear right.');
    sheet.getRange(start + '18')
      .setFormula('=LET(flags,' + lookup('Flags', '""') + ',IF(flags<>"",flags,' +
        'IF(ISNUMBER(' + lastSeen + '),"No flags reported","No telemetry yet")))');

    const v = function (row) { return '$' + valueCol + '$' + row; };
    const flags = 'LOWER(TO_TEXT($' + start + '$18))';
    const critical = [
      'NOT(ISNUMBER(' + lastSeen + '))',
      'N(' + v(10) + ')>' + APP.STALE_HOURS,
      'REGEXMATCH(LOWER(TO_TEXT(' + v(16) + ')),"^(true|yes|y|1|active)$")',
      'N(' + v(17) + ')>' + kmToMi(THRESHOLDS.MIL_DISTANCE_KM),
      'N(' + v(13) + ')>' + cToF(THRESHOLDS.COOLANT_NOW_MAX_C),
      'REGEXMATCH(' + flags + ',"stale|no (recent )?data|(recent|active) (dtc|trouble code)|diagnostic trouble code|\\bmil\\b|check.engine|coolant.* is high")',
    ];
    const advisory = [
      'AND(ISNUMBER(' + v(11) + '),' + v(11) + '<' + THRESHOLDS.FUEL_MIN_PCT + ')',
      'AND(ISNUMBER(' + v(12) + '),' + v(12) + '<' + THRESHOLDS.BATTERY_NOW_MIN_V + ')',
      'REGEXMATCH(' + flags + ',"12\\s*v|batt|coolant|tire|tyre|placard|low fuel|fuel low|fuel level.*below")',
    ];
    rules.push(dashRule_(card, 'OR(' + critical.join(',') + ')', owner, true));
    rules.push(dashRule_(card, 'OR(' + advisory.join(',') + ')', owner, false));
  });
  sheet.setConditionalFormatRules(rules);
  sheet.setRowHeight(4, 25);
  sheet.setRowHeight(8, 26);
  sheet.setRowHeight(18, 64);

  dashHeading_(sheet, 'A20:F20', 'Fusion · P2196', '#172B45');
  sheet.setRowHeights(21, 5, 24);
  sheet.getRange('A21:F25').merge().setWrap(true).setBackground('#F2F5F9');
  sheet.getRange('A21').setValue(P2196_NOTE);
}

function dashRule_(range, condition, owner, critical) {
  return SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied('=AND(' + owner + ',' + condition + ')')
    .setBackground(critical ? '#FEE2E2' : '#FEF3C7')
    .setFontColor(critical ? '#7F1D1D' : '#78350F').setRanges([range]).build();
}

function dashBuildTimeline_(sheet, trouble, eventHours) {
  dashHeading_(sheet, 'A123:F123', 'Recent trouble codes', '#172B45').setFontSize(12);
  sheet.getRange('A124:F124').setValues([['Reported at', 'Car', 'Code', 'Fuel (%)', 'Peak mph*', 'Source']])
    .setFontWeight('bold').setBackground('#E4EBF3');
  const fields = ['Reported at', 'Car', 'Code', 'Fuel %', 'Max mph in 20 min before', 'Source']
    .map(trouble.ref);
  sheet.getRange('A125').setFormula('=IFNA(ARRAY_CONSTRAIN(SORT(FILTER(HSTACK(' + fields.join(',') +
    '),ISNUMBER(' + fields[0] + ')),1,FALSE),8,6),"")');
  sheet.getRange('A125:A132').setNumberFormat('mmm d, hh:mm');
  sheet.getRange('A133:F133').merge();
  sheet.getRange('A133').setFormula('=IF(ISNUMBER(A125),"*Peak speed in the 20 minutes before the event","No trouble codes recorded")');
  sheet.getRange('A134:F134').merge().setWrap(true);
  sheet.getRange('A134')
    .setFormula('=IF(ISNUMBER(A125),"Latest event · "&B125&" · "&C125&" · "&TEXT(A125,"mmm d, yyyy hh:mm")&' +
      'IF(COUNT(' + eventHours + ')=0," · No hourly fuel or speed in this window",""),"")');
  sheet.setRowHeight(134, 30);
}

/** Emits chart data with one row per timestamp and stable columns even for absent signals. */
function dashTrendFormula_(source, dateField, metrics, references, extraFilter) {
  const times = source.ref(dateField);
  const cars = source.ref('Car');
  const sentinel = '-1E99';
  const values = metrics.map(function (metric) {
    const s = source.ref(metric.field);
    return 'IF((' + cars + '="' + metric.car.name + '")*ISNUMBER(' + s + '),' + s + ',' + sentinel + ')';
  });
  const aggregate = metrics.map(function (_, index) { return 'max(Col' + (index + 2) + ')'; });
  const query = 'select Col1,' + aggregate.join(',') + ' group by Col1 order by Col1 label ' +
    ['Col1'].concat(aggregate).map(function (name) { return name + " ''"; }).join(',');
  const condition = extraFilter || 'IF(TO_TEXT(\'Dashboard\'!$B$6)="All",times>0,' +
    'times>=TODAY()-IFERROR(VALUE(\'Dashboard\'!$B$6),30)+1)';
  const columns = ['times'].concat(values);
  const refColumns = references.map(function (ref) { return 'IF(INDEX(grouped,0,1)>0,' + ref.value + ',)'; });
  const output = 'IF(grouped=' + sentinel + ',"",grouped)';
  const hasMetric = values.map(function (_, i) { return 'INDEX(points,0,' + (i + 2) + ')<>' + sentinel; });
  // Use a numeric sentinel inside QUERY so a sparse series stays numeric.
  return '=IFNA(ARRAYFORMULA(LET(times,' + times + ',points,HSTACK(' + columns.join(',') +
    '),grouped,QUERY(FILTER(points,ISNUMBER(times),' + condition + ',(' + hasMetric.map(function (x) {
      return '(' + x + ')';
    }).join('+') + ')>0),"' + query + '",0),' +
    (refColumns.length ? 'HSTACK(' + [output].concat(refColumns).join(',') + ')' : output) + ')),"")';
}

function dashChartSpecs_(history, daily) {
  const dayFormat = 'mmm d, yyyy';
  const hourFormat = 'mmm d, hh:mm';
  const dailyRows = Math.max(1000, daily.rows + SCHEDULE.DAILY_REBUILD_DAYS);
  // Cover all hourly backfill buckets plus room for new data without a rebuild.
  const backfillHours = Math.ceil((Date.now() - Date.parse(BACKFILL.HARD_STOP_ISO)) / 3600000);
  // A year of headroom so the "All" range keeps working without a rebuild.
  const hourlyRows = Math.max(history.rows + 1, backfillHours) + 366 * 24;
  const byCar = function (field) {
    return VEHICLES.map(function (car) { return { car: car, label: car.name, field: field }; });
  };
  const reference = function (label, value, dash) {
    return { label: label, value: value, lineDashStyle: dash || [5, 4] };
  };
  function trend(title, unit, source, metrics, refs, options) {
    const hourly = source === history;
    const dateField = hourly ? 'Hour' : 'Date';
    return {
      title: title, unit: unit, dateFormat: hourly ? hourFormat : dayFormat,
      headers: [dateField].concat(metrics.concat(refs).map(function (s) { return s.label; })),
      rows: options.rows || (hourly ? hourlyRows : dailyRows),
      series: metrics.map(function (s) {
        return Object.assign({ color: s.car.color }, s.style);
      }).concat(refs.map(function (s) { return { color: '#64748B', lineDashStyle: s.lineDashStyle }; })),
      type: options.type || Charts.ChartType.LINE,
      secondaryUnit: options.secondaryUnit,
      formula: dashTrendFormula_(source, dateField, metrics, refs, options.filter),
    };
  }

  // Only cars whose dongle reports tire pressure get tire and placard series (the HR-V
  // has none); with no Signals data yet, keep every car so the layout is stable.
  const signalRows = readRows_(TABS.SIGNALS.name);
  const tireCars = VEHICLES.filter(function (car) {
    return signalRows.some(function (r) { return r['Car'] === car.name && r['Signal'] === SIGNALS.tireFL; });
  });
  const tireVehicles = tireCars.length ? tireCars : VEHICLES;
  const tires = tireVehicles.flatMap(function (car) {
    return ['FL', 'FR', 'RL', 'RR'].map(function (wheel, index) {
      const style = [{}, { lineDashStyle: [7, 3] }, { lineDashStyle: [2, 3] }, { lineDashStyle: [9, 3, 2, 3] }];
      return { car: car, label: car.name + ' ' + wheel, field: 'Tire ' + wheel + ' (psi)', style: style[index] };
    });
  });
  const placards = tireVehicles.flatMap(function (car, index) {
    const psi = car.placardPsi;
    if (psi.front === psi.rear) return [reference(car.name + ' placard ' + psi.front, psi.front)];
    return [reference(car.name + ' front ' + psi.front, psi.front, [8 + index, 4]),
      reference(car.name + ' rear ' + psi.rear, psi.rear, [3, 4])];
  });
  const eventSeries = VEHICLES.flatMap(function (car) {
    return [
      { car: car, field: 'Fuel % (last)', label: car.name + ' fuel', style: { targetAxisIndex: 0 } },
      { car: car, field: 'Speed max (mph)', label: car.name + ' speed',
        style: { targetAxisIndex: 1, lineDashStyle: [6, 3] } },
    ];
  });
  const reported = "'Dashboard'!$A$125";
  const eventCar = "'Dashboard'!$B$125";
  const batteryReference = THRESHOLDS.BATTERY_AVG24_MIN_V;
  const coolantReference = cToF(THRESHOLDS.COOLANT_24H_PEAK_MIN_C);
  return [
    trend('Fuel level', 'Fuel (%)', history, byCar('Fuel % (last)'), [], {}),
    trend('Daily miles', 'Miles', daily, byCar('Miles driven'), [], { type: Charts.ChartType.COLUMN }),
    trend('Average 12V battery voltage', 'Volts', daily, byCar('12V avg (V)'),
      [reference(batteryReference + ' V reference', batteryReference)], {}),
    trend('Daily coolant peak', 'Coolant (°F)', daily, byCar('Coolant peak (°F)'),
      [reference(coolantReference + ' °F reference', coolantReference)], {}),
    trend('Tire pressures', 'Pressure (psi)', history, tires, placards, {}),
    trend('Estimated MPG per fill-up', 'MPG (estimated)', daily, byCar('Est MPG'), [],
      { type: Charts.ChartType.SCATTER }),
    trend('Fuel and speed near the latest trouble code', 'Fuel (%)', history, eventSeries, [], {
      rows: 12, secondaryUnit: 'Peak speed (mph)',
      filter: 'ISNUMBER(' + reported + ')*(' + history.ref('Car') + '=' + eventCar + ')*' +
        '(times>=FLOOR(' + reported + ',1/24)-2/24)*(times<=FLOOR(' + reported + ',1/24)+2/24)',
    }),
  ];
}

function dashBuildChart_(makeBuilder, source, spec, row) {
  const axes = { 0: { title: spec.unit, gridlines: { count: 4 } } };
  if (spec.secondaryUnit) axes[1] = { title: spec.secondaryUnit, gridlines: { count: 0 } };
  const options = {
    width: 600,
    height: 300,
    title: spec.title,
    colors: spec.series.map(function (s) { return s.color; }),
    series: spec.series.reduce(function (o, s, i) { o[i] = s; return o; }, {}),
    interpolateNulls: true,
    pointSize: spec.type === Charts.ChartType.SCATTER || spec.secondaryUnit ? 4 : 2,
    hAxis: { gridlines: { count: 4 }, format: spec.secondaryUnit ? 'HH:mm' : 'MMM d' },
    vAxes: axes,
    legend: { position: 'bottom', textStyle: { fontSize: 10 } },
    chartArea: { left: 65, top: 45, height: '58%' },
  };
  // Sheets embedded charts accept only part of the Google Charts option set and reject
  // the rest ("The chart option is no longer supported: chartArea.right"), naming one
  // option at a time. Drop each rejected option and retry, so one unsupported styling
  // detail never stops the dashboard from being built.
  const dropped = [];
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      let builder = makeBuilder().setChartType(spec.type).addRange(source).setNumHeaders(1)
        .setHiddenDimensionStrategy(Charts.ChartHiddenDimensionStrategy.SHOW_BOTH)
        .setPosition(row, 1, 0, 0);
      Object.keys(options).forEach(function (key) { builder = builder.setOption(key, options[key]); });
      const built = builder.build();
      if (dropped.length) {
        logRun_('buildDashboard', null, true, 'Chart "' + spec.title + '": Sheets rejected option(s) ' +
          dropped.join(', ') + '; built without them.');
      }
      return built;
    } catch (e) {
      const m = /no longer supported:\s*([\w.]+)|not supported:\s*([\w.]+)|[Uu]nsupported (?:chart )?option:?\s*([\w.]+)/
        .exec(String(e && e.message));
      const path = m && (m[1] || m[2] || m[3]).replace(/\.+$/, '');   // the message ends with a period
      if (!path || !dashDropOption_(options, path.split('.'))) throw e;
      dropped.push(path);
    }
  }
  throw new Error('buildDashboard: too many rejected chart options for "' + spec.title + '"');
}

/**
 * Removes the option at `segs` from a nested options object. A path without
 * series indices (e.g. series.lineDashStyle) is removed from every indexed child.
 * Returns true when something was removed.
 */
function dashDropOption_(obj, segs) {
  if (!obj || typeof obj !== 'object' || !segs.length) return false;
  const head = segs[0];
  if (segs.length === 1) {
    if (Object.prototype.hasOwnProperty.call(obj, head)) { delete obj[head]; return true; }
  } else if (Object.prototype.hasOwnProperty.call(obj, head)) {
    if (dashDropOption_(obj[head], segs.slice(1))) {
      if (obj[head] && typeof obj[head] === 'object' && !Object.keys(obj[head]).length) delete obj[head];
      return true;
    }
  }
  // Indexed children (series, vAxes): apply the same path to each of them.
  let removed = false;
  Object.keys(obj).filter(function (k) { return /^\d+$/.test(k); }).forEach(function (k) {
    if (dashDropOption_(obj[k], segs)) removed = true;
  });
  return removed;
}
