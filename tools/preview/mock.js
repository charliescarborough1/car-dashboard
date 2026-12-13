(() => {
  const mode = new URL(location.href).searchParams.get('state');
  let failOnce = mode === 'error';
  let refreshes = 0;
  const analyses = [];
  function dataFor({ range, car }) {
    const source = fixtureData[range] || fixtureData['30'];
    const data = structuredClone(source);
    const until = Date.parse(data.meta.generatedAt);
    const cutoff = range === 'all' ? -Infinity : until - Number(range) * 86400000;
    data.trouble = data.trouble.concat(analyses.filter((row) => Date.parse(row.at) >= cutoff))
      .sort((a, b) => b.at.localeCompare(a.at));
    if (refreshes) data.meta.updatedAt = new Date(until + refreshes * 60000).toISOString();

    if (car !== 'all') {
      const carName = data.vehicles.find((vehicle) => vehicle.key === car)?.name;
      data.meta.car = car;
      data.vehicles = data.vehicles.filter((vehicle) => vehicle.key === car);
      for (const field of ['status', 'trouble', 'health']) data[field] = data[field].filter((row) => row.car === car);
      for (const field of ['history', 'daily']) data[field] = data[field].filter((row) => row[1] === car);
      data.errors = data.errors.filter((row) => !row.car || row.car === carName);
      if (data.lastRun?.car && data.lastRun.car !== carName) data.lastRun = data.errors[0] || null;
      if (car !== 'fusion') data.p2196Note = '';
    }
    if (mode === 'empty') {
      for (const field of ['status', 'trouble', 'health', 'history', 'daily', 'errors']) data[field] = [];
      data.meta.updatedAt = null;
      data.lastRun = null;
    }
    return data;
  }

  function runner(success, failure) {
    function deliver(handler) {
      const delay = mode === 'loading' ? 9000 : 420;
      setTimeout(() => {
        try { success?.(handler()); } catch (err) { failure?.(err); }
      }, delay);
    }
    return {
      withSuccessHandler(callback) { return runner(callback, failure); },
      withFailureHandler(callback) { return runner(success, callback); },
      getDashboardData(options) {
        deliver(() => {
          if (failOnce) {
            failOnce = false;
            throw new Error('Preview of a temporary data failure.');
          }
          return dataFor(options);
        });
      },
      refreshNow() {
        deliver(() => {
          refreshes++;
          return { ok: true, message: 'Sample telemetry refreshed.' };
        });
      },
      analyzeMomentFromUi(car, at) {
        deliver(() => {
          analyses.push({ car, at, source: 'manual', code: '', fuel: 54, coolant: 177,
            outside: 43, engineRun: 16.2, sinceFill: null, highway: 'No highway samples recorded.' });
          return { ok: true, message: 'Sample analysis saved.' };
        });
      },
    };
  }
  window.google = { script: { run: runner() } };
})();
