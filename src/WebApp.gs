/** Owner-only web app. Deployment access is set in the Apps Script manifest. */
function doGet(e) {
  return HtmlService.createTemplateFromFile('Index').evaluate()
    .setTitle('Car Dashboard')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function webInclude_(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

function getDashboardData(opts) {
  try {
    return webDashboardData_(opts);
  } catch (err) {
    throw new Error('Could not read the Dashboard spreadsheet. Try again in a moment.');
  }
}

function refreshNow() {
  try {
    const result = collect();
    if (result === null) return { ok: false, message: 'The collector is busy. Try again shortly.' };
    if (result === false) return { ok: false, message: 'Some telemetry could not be refreshed. See recent runs.' };
    return { ok: true, message: 'Telemetry refreshed.' };
  } catch (err) {
    return { ok: false, message: 'Refresh failed. See recent runs or try again.' };
  }
}

function analyzeMomentFromUi(carKey, iso) {
  const car = VEHICLES.find(function (vehicle) { return vehicle.key === carKey; });
  const time = typeof iso === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(iso)
    ? new Date(iso) : null;
  if (!car || !time || !Number.isFinite(time.getTime()) || time.getTime() > Date.now()) {
    return { ok: false, message: 'Choose a vehicle and a valid date and time in the past.' };
  }
  try {
    const event = analyzeMoment(car.key, time.toISOString());
    return event ? { ok: true, message: 'Analysis saved to Trouble codes.' }
      : { ok: false, message: 'No telemetry was available for that moment, or another run is active.' };
  } catch (err) {
    return { ok: false, message: 'Analysis failed. See recent runs or try another time.' };
  }
}

function webDashboardData_(opts) {
  const range = String(opts && opts.range || '30').toLowerCase();
  const days = ['7', '30', '90', 'all'].includes(range) ? range : '30';
  const requestedCar = opts && opts.car;
  const chosen = VEHICLES.find(function (vehicle) { return vehicle.key === requestedCar; });
  const vehicles = chosen ? [chosen] : VEHICLES;
  const keys = new Map(vehicles.map(function (vehicle) { return [vehicle.name, vehicle.key]; }));
  const now = new Date();
  const dayMs = 86400000;
  const cutoff = days === 'all' ? 0 : now.getTime() - Number(days) * dayMs;
  const localDay = Utilities.formatDate(now, APP.TZ, 'yyyy-MM-dd');
  const firstDay = days === 'all' ? '' : new Date(Date.parse(localDay) - (Number(days) - 1) * dayMs)
    .toISOString().slice(0, 10);
  const matching = function (tab) {
    return readRows_(tab.name).filter(function (row) { return keys.has(row.Car); });
  };
  const dated = function (rows, field, min, max, limit, newestFirst) {
    const dates = rows.filter(function (row) {
      const time = webDate_(row[field]);
      return time && time >= min && time <= max;
    });
    dates.sort(function (a, b) { return newestFirst ? b[field] - a[field] : a[field] - b[field]; });
    return dates.slice(0, limit);
  };

  const statusRows = readRows_(TABS.STATUS.name);
  const status = statusRows.filter(function (row) { return keys.has(row.Car); }).map(function (row) {
    return {
      car: keys.get(row.Car), lastSeen: webDate_(row['Last seen']), updatedAt: webDate_(row['Updated at']),
      fuel: webNumber_(row['Fuel %']), gallons: webNumber_(row['Fuel (est gal)']),
      volts: webNumber_(row['12V (V)']), coolant: webNumber_(row['Coolant (°F)']),
      outside: webNumber_(row['Outside (°F)']), odometer: webNumber_(row['Odometer (mi)']),
      tires: ['FL', 'FR', 'RL', 'RR'].map(function (side) { return webNumber_(row['Tire ' + side + ' (psi)']); }),
      code: webText_(row['Last DTC'], 100), codeAt: webDate_(row['DTC time']),
      active: /^(y|yes|true|1)$/i.test(String(row['DTC active?'])),
      flags: webFlags_(row.Flags),
    };
  });
  const dailyFields = ['Miles driven', '12V avg (V)', 'Coolant peak (°F)', 'Est MPG'];
  const daily = matching(TABS.DAILY).filter(function (row) {
    const date = webDate_(row.Date);
    return date && date.slice(0, 10) >= firstDay && date.slice(0, 10) <= localDay;
  }).sort(function (a, b) { return a.Date - b.Date; }).map(function (row) {
    return [webDate_(row.Date), keys.get(row.Car)].concat(dailyFields.map(function (field) { return webNumber_(row[field]); }));
  });

  const earliest = new Date(cutoff).toISOString();
  const latest = now.toISOString();
  const history = dated(matching(TABS.HISTORY), 'Hour', earliest, latest, Infinity, false);
  const samples = webSampleHistory_(history, vehicles, keys);
  const trouble = dated(matching(TABS.TROUBLE), 'Reported at', earliest, latest, 40, true).map(function (row) {
    return {
      at: webDate_(row['Reported at']), car: keys.get(row.Car), code: webText_(row.Code, 100),
      source: webText_(row.Source, 30), engineRun: webNumber_(row['Engine run (min)']),
      outside: webNumber_(row['Outside (°F)']), coolant: webNumber_(row['Coolant (°F)']),
      fuel: webNumber_(row['Fuel %']), sinceFill: webNumber_(row['Min since fill-up']),
      highway: webText_(row['Highway before'], 1400), notes: webText_(row.Notes, 350),
    };
  });
  const health = dated(matching(TABS.HEALTH), 'Date', firstDay, latest, 40, true).map(function (row) {
    return {
      at: webDate_(row.Date), car: keys.get(row.Car), flags: webFlags_(row.Flags),
      fuel: webNumber_(row['Fuel %']), volts: webNumber_(row['12V 24h avg']),
      coolant: webNumber_(row['Coolant 24h max (°F)']), minTire: webNumber_(row['Min tire (psi)']),
    };
  });
  const matchingLogs = readRows_(TABS.LOG.name).filter(function (row) {
    return !chosen || !row.Car || keys.has(row.Car);
  });
  const logs = dated(matchingLogs, 'Time', '', latest, Infinity, true);
  const errors = logs.filter(function (row) { return /^(error|skipped)$/i.test(row.Result); }).slice(0, 8);
  return {
    meta: {
      range: days, car: chosen ? chosen.key : 'all', generatedAt: latest, timezone: APP.TZ,
      updatedAt: statusRows.map(function (row) { return webDate_(row['Updated at']); }).filter(Boolean).sort().pop() || null,
      staleHours: APP.STALE_HOURS, historyBucketHours: samples.bucketHours,
      references: { volts: THRESHOLDS.BATTERY_AVG24_MIN_V, coolant: cToF(THRESHOLDS.COOLANT_24H_PEAK_MIN_C),
        tireDrop: THRESHOLDS.TIRE_BELOW_PLACARD_PSI },
    },
    vehicles: vehicles.map(function (car) {
      return { key: car.key, name: car.name, label: car.label, color: car.color,
        placard: { front: car.placardPsi.front, rear: car.placardPsi.rear }, tank: car.tankGal };
    }),
    status: status, daily: daily, history: samples.rows, trouble: trouble, health: health,
    lastRun: logs.length ? webRun_(logs[0]) : null, errors: errors.map(webRun_),
    p2196Note: keys.has('Fusion') ? P2196_NOTE : '',
  };
}

function webDate_(value) {
  return value && typeof value.toISOString === 'function' && Number.isFinite(value.getTime())
    ? value.toISOString() : null;
}

function webNumber_(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function webText_(value, max) {
  return value === '' || value == null ? '' : scrubSecrets_(String(value)).slice(0, max);
}

function webFlags_(value) {
  return webText_(value, 720).split(/;\s+(?=[A-Z0-9])|\n+/).map(function (flag) {
    return flag.trim();
  }).filter(Boolean).map(function (flag) {
    return {
      text: flag,
      severity: /^(?:no (?:recent )?data|stale|diagnostic trouble code|recent trouble code|active (?:dtc|trouble code)|check.engine|mil\b)|^coolant.* is high/i.test(flag)
        ? 'critical' : 'advisory',
    };
  });
}

function webRun_(row) {
  return {
    at: webDate_(row.Time), fn: webText_(row.Function, 60), car: webText_(row.Car, 25),
    result: webText_(row.Result, 12), message: webText_(row.Message, 500),
  };
}

/** Preserve hourly rows for short ranges. For long ranges, keep the latest
 * fuel reading and each wheel’s mean per time bucket, separately for each car. */
function webSampleHistory_(history, vehicles, keys) {
  const maxPoints = 750;
  const fields = ['Fuel % (last)', 'Tire FL (psi)', 'Tire FR (psi)', 'Tire RL (psi)', 'Tire RR (psi)'];
  const hour = 3600000;
  const output = [];
  let maxBucketHours = 1;
  vehicles.forEach(function (vehicle) {
    const rows = history.filter(function (row) {
      return row.Car === vehicle.name && fields.some(function (field) { return webNumber_(row[field]) !== null; });
    });
    if (rows.length <= maxPoints) {
      rows.forEach(function (row) {
        output.push([webDate_(row.Hour), keys.get(row.Car)].concat(fields.map(function (field) { return webNumber_(row[field]); })));
      });
      return;
    }
    const size = Math.ceil((rows[rows.length - 1].Hour - rows[0].Hour + hour) / hour / (maxPoints - 1));
    maxBucketHours = Math.max(maxBucketHours, size);
    const buckets = new Map();
    rows.forEach(function (row) {
      const bucket = Math.floor(row.Hour.getTime() / (size * hour));
      let item = buckets.get(bucket);
      if (!item) {
        item = { fuel: null, totals: [0, 0, 0, 0], counts: [0, 0, 0, 0] };
        buckets.set(bucket, item);
      }
      item.at = webDate_(row.Hour);
      const fuel = webNumber_(row[fields[0]]);
      if (fuel !== null) item.fuel = fuel;
      fields.slice(1).forEach(function (field, wheel) {
        const value = webNumber_(row[field]);
        if (value !== null) {
          item.totals[wheel] += value;
          item.counts[wheel]++;
        }
      });
    });
    buckets.forEach(function (item) {
      output.push([item.at, vehicle.key, item.fuel].concat(item.totals.map(function (total, wheel) {
        return item.counts[wheel] ? round_(total / item.counts[wheel], DP.psi) : null;
      })));
    });
  });
  output.sort(function (a, b) { return a[0].localeCompare(b[0]); });
  return { rows: output, bucketHours: maxBucketHours };
}
