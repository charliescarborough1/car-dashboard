/** Harness self-test: triggers, locks, properties, cache, mail, utilities. */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(30).create();
  ScriptApp.newTrigger('daily').timeBased().everyDays(1).atHour(9).nearMinute(0).inTimezone('America/New_York').create();
  return ScriptApp.getProjectTriggers().map(function (t) {
    return [t.getHandlerFunction(), t.getEventType() === ScriptApp.EventType.CLOCK, typeof t.getUniqueId()];
  });
}
function addHourlyTriggers(n) { for (var i = 0; i < n; i++) ScriptApp.newTrigger('tick').timeBased().everyHours(1).create(); }
function badMinutes() { ScriptApp.newTrigger('tick').timeBased().everyMinutes(7).create(); }
function tick(e) { return 'tick:' + (e && e.triggerUid); }

function guarded() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return 'skipped';
  try { return 'ran'; } finally { lock.releaseLock(); }
}
function forgetToRelease() { LockService.getScriptLock().tryLock(10); return LockService.getScriptLock().hasLock(); }

function propsAndCache() {
  const p = PropertiesService.getScriptProperties();
  p.setProperty('A', 1).setProperties({ B: 'two', C: 'three' });
  p.deleteProperty('C');
  const c = CacheService.getScriptCache();
  c.put('k', 'v', 60);
  c.putAll({ x: '1', y: '2' }, 600);
  return { a: p.getProperty('A'), missing: p.getProperty('nope'), keys: p.getKeys().sort(), cached: c.get('k'), all: c.getAll(['x', 'y', 'z']) };
}
function cacheGet(k) { return CacheService.getScriptCache().get(k); }

function sendBoth() {
  MailApp.sendEmail({ to: 'a@example.com', subject: 'Object form', body: 'b1', htmlBody: '<b>b1</b>', name: 'Car Dashboard' });
  MailApp.sendEmail('b@example.com', 'Positional', 'b2', { name: 'Car Dashboard' });
  return MailApp.getRemainingDailyQuota();
}

function utilities() {
  const bytes = Utilities.base64Decode('/w==');
  return {
    b64: Utilities.base64Encode('héllo'),
    b64ws: Utilities.base64EncodeWebSafe([251, 255]),
    decoded: bytes,
    decodedWs: Utilities.base64DecodeWebSafe('-_8='),
    blob: Utilities.newBlob('abc').getBytes(),
    blobStr: Utilities.newBlob([104, 105]).getDataAsString(),
    sha256: Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'abc').length,
    sha256first: Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'abc')[0],
    fmt: Utilities.formatDate(new Date('2026-12-13T15:04:05Z'), 'America/New_York', "yyyy-MM-dd HH:mm:ss EEE a 'local'"),
    fmtSummer: Utilities.formatDate(new Date('2026-07-04T16:00:00Z'), 'America/New_York', 'yyyy-MM-dd HH:mm Z'),
    fmtUtc: Utilities.formatDate(new Date('2026-12-13T15:04:05Z'), 'UTC', "yyyy-MM-dd'T'HH:mm:ss'Z'"),
    uuid: Utilities.getUuid(),
    tz: Session.getScriptTimeZone(),
    me: Session.getEffectiveUser().getEmail(),
  };
}
