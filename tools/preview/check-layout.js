'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');

const chromeBin = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');

async function until(read, ready, label) {
  for (let i = 0; i < 80; i++) {
    const result = await read();
    if (ready(result)) return result;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function connect(endpoint) {
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const pending = new Map();
  let id = 0;
  socket.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data);
    if (pending.has(reply.id)) pending.get(reply.id)(reply);
  });
  return {
    close: () => socket.close(),
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const request = ++id;
        const timer = setTimeout(() => {
          pending.delete(request);
          reject(new Error('Timed out calling ' + method));
        }, 10000);
        pending.set(request, (reply) => {
          clearTimeout(timer);
          pending.delete(request);
          if (reply.error) reject(new Error(reply.error.message));
          else resolve(reply.result);
        });
        socket.send(JSON.stringify({ id: request, method, params }));
      });
    },
  };
}

// Runs inside the preview page with its synthetic data.
function layout() {
  const documentWidth = document.documentElement.clientWidth;
  const cards = Array.from(document.querySelectorAll('.vehicle-card'));
  const charts = Array.from(document.querySelectorAll('.chart-plot > svg'));
  const elements = document.querySelectorAll('#refresh, .tire-tile, .vehicle-heading .chip, .flags .chip, .chart-card');
  return {
    width: innerWidth,
    documentWidth,
    scrollWidth: document.documentElement.scrollWidth,
    clipped: Array.from(elements).filter((node) => {
      const bounds = node.getBoundingClientRect();
      return bounds.left < 0 || bounds.right > documentWidth + 0.5 || node.scrollWidth > node.clientWidth + 1;
    }).map((node) => node.className),
    vehicles: cards.length,
    stacked: cards.every((card) => {
      const [readings, tires] = card.querySelector('.vehicle-body').children;
      return tires.getBoundingClientRect().top >= readings.getBoundingClientRect().bottom;
    }),
    charts: charts.length,
    chartsFit: charts.every((svg) => Math.abs(svg.viewBox.baseVal.width - svg.clientWidth) <= 1),
  };
}

async function main() {
  require('./build');
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'car-dashboard-preview-'));
  const chrome = spawn(chromeBin, ['--headless=new', '--no-first-run', '--disable-background-networking',
    '--disable-component-update', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'],
  { stdio: 'ignore' });
  let browser;
  let spawnError;
  chrome.on('error', (err) => { spawnError = err; });
  try {
    const activePort = path.join(profile, 'DevToolsActivePort');
    const portFile = await until(() => {
      if (spawnError) throw spawnError;
      return fs.readFile(activePort, 'utf8').catch((err) => {
        if (err.code !== 'ENOENT') throw err;
        return '';
      });
    }, Boolean, 'Chrome debugging port');
    const port = portFile.split('\n')[0];
    const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    browser = await connect(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    const preview = pathToFileURL(path.join(__dirname, 'index.html')).href;
    for (const width of [360, 390]) {
      await browser.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: true });
      await browser.send('Page.navigate', { url: preview + '?width=' + width });
      const result = await until(async () => {
        const evaluation = await browser.send('Runtime.evaluate', {
          expression: '(' + layout.toString() + ')()', returnByValue: true,
        });
        return evaluation.result.value;
      }, (report) => report?.width === width && report.vehicles === 2 && report.charts === 6 && report.chartsFit,
      width + ' px preview');
      assert.equal(result.documentWidth, width);
      assert.ok(result.scrollWidth <= width, JSON.stringify(result));
      assert.deepEqual(result.clipped, []);
      assert.ok(result.stacked, 'Fuel and tire panels must stack at ' + width + ' px');
      console.log(width + ' px: no horizontal overflow, stacked panels, six container-sized charts');
    }
  } finally {
    browser?.close();
    if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
      const stopped = once(chrome, 'exit');
      chrome.kill();
      await stopped;
    }
    await fs.rm(profile, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
