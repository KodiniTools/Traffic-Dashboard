// Tests der Zähl-Logik (Seitenaufrufe / Besucher / Top Seiten).
// server.js startet beim Laden den HTTP-Server und exportiert nichts. Damit
// der Produktivstart (PM2) unverändert bleibt, wird der Quelltext hier ohne
// app.listen(...) als Modul kompiliert. Aufruf: npm test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const file = path.join(__dirname, '..', 'server.js');
const src = fs.readFileSync(file, 'utf8').replace(/app\.listen\([\s\S]*$/, '') +
  '\nmodule.exports = { parseLogLine, aggregateStats, detectBehavioralBots, getStartOfDaysAgoZurich, getZurichDateString };';
const mod = new Module(file);
mod.filename = file;
mod.paths = Module._nodeModulePaths(path.dirname(file));
mod._compile(src, file);
const { parseLogLine, aggregateStats, detectBehavioralBots, getStartOfDaysAgoZurich, getZurichDateString } = mod.exports;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const line = (ip, p, status, ua = UA, time = '10:00:00') =>
  `${ip} - - [05/Nov/2026:${time} +0100] "GET ${p} HTTP/1.1" ${status} 100 "-" "${ua}"`;

test('Fehlerseiten (4xx/5xx) zählen nicht als Seitenaufruf/Besucher', () => {
  const entries = [
    line('1.1.1.1', '/gibtsnicht', 404),
    line('1.1.1.2', '/server-status', 403),
    line('1.1.1.3', '/', 500),
    line('1.1.1.4', '/', 200),
    line('1.1.1.5', '/', 304)
  ].map(parseLogLine);
  const stats = aggregateStats(entries);
  assert.strictEqual(stats.humanPageViews, 2);
  assert.strictEqual(stats.uniqueVisitors, 2);
  assert.deepStrictEqual(stats.topPagesDetailed.map(p => p.path), ['/']);
  // ...bleiben aber in der Fehlerseiten-Liste sichtbar
  assert.deepStrictEqual(stats.errorPages, [{ path: '/gibtsnicht', count: 1 }]);
});

test('Cubot-Handys und X-In-App-Browser sind keine Bots, Twitterbot schon', () => {
  const cubot = parseLogLine(line('2.2.2.1', '/', 200,
    'Mozilla/5.0 (Linux; Android 12; CUBOT KingKong 9) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36'));
  const xApp = parseLogLine(line('2.2.2.2', '/', 200,
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Twitter for iPhone/10.50'));
  const twitterbot = parseLogLine(line('2.2.2.3', '/', 200, 'Twitterbot/1.0'));
  assert.strictEqual(cubot.isPageView, true);
  assert.strictEqual(xApp.isPageView, true);
  assert.strictEqual(twitterbot.isBot, true);
});

test('Scanner mit Browser-UA bleibt als getarnter Crawler erkannt, auch wenn Probes 404 liefern', () => {
  const entries = ['/a', '/b', '/c', '/d', '/e'].map((p, i) => line('3.3.3.3', p, 404, UA, `10:00:0${i}`));
  entries.push(line('3.3.3.3', '/', 200, UA, '10:00:09'));
  const parsed = entries.map(parseLogLine);
  detectBehavioralBots(parsed);
  assert.ok(parsed.every(e => e.botName === 'cloaked' && !e.isPageView));
});

test('Rollende Zeiträume beginnen um 00:00 Zürich', () => {
  const start = getStartOfDaysAgoZurich(14);
  const zurichTime = start.toLocaleTimeString('de-CH', { timeZone: 'Europe/Zurich', hour12: false });
  assert.strictEqual(zurichTime, '00:00:00');
  const days = Math.round((new Date(getZurichDateString() + 'T00:00:00Z') - new Date(getZurichDateString(start) + 'T00:00:00Z')) / 86400000);
  assert.strictEqual(days, 13); // heute + 13 volle Vortage = 14 Kalendertage
  assert.strictEqual(getZurichDateString(getStartOfDaysAgoZurich(1)), getZurichDateString());
});

test('getZurichDateString (gecachter Formatter) = toLocaleDateString, auch über Zeitumstellung', () => {
  const tz = { timeZone: 'Europe/Zurich' };
  // Um die Zeitumstellungen 2026 (29.03./25.10.) und Mitternacht herum
  for (const iso of ['2026-03-28T22:59:59Z', '2026-03-28T23:00:00Z', '2026-03-29T00:59:59Z', '2026-03-29T01:00:00Z',
    '2026-10-24T21:59:59Z', '2026-10-24T22:00:00Z', '2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z', '2026-12-31T23:00:00Z']) {
    const d = new Date(iso);
    assert.strictEqual(getZurichDateString(d), d.toLocaleDateString('en-CA', tz), iso);
  }
});

test('Besucher (bestätigt): zählt IPs mit Ansichts-Meldung (v=1), Kurzbesuche = ohne regulären Heartbeat', () => {
  const raw = [
    line('4.4.4.1', '/texteditor/app?lang=en', 200, UA, '10:00:00'),
    line('4.4.4.1', '/__kt_hb?v=1&t=1', 204, UA, '10:00:01'),
    line('4.4.4.1', '/__kt_hb?t=2', 204, UA, '10:00:31'),   // blieb > 30 s aktiv
    line('4.4.4.2', '/audio-cutter/', 200, UA, '10:01:00'),
    line('4.4.4.2', '/__kt_hb?v=1&t=3', 204, UA, '10:01:01'), // Kurzbesuch
    line('4.4.4.3', '/__kt_hb?v=1&t=4', 204, UA, '10:02:00'), // Seite aus Browser-Cache
    line('4.4.4.4', '/', 200, UA, '10:03:00'),                // kein JavaScript -> nicht bestätigt
    line('4.4.4.5', '/__kt_hb?v=1&t=5', 204, 'Googlebot/2.1', '10:04:00') // Bot-UA verworfen
  ].map(parseLogLine).filter(Boolean);
  const entries = raw.filter(e => !e.isHeartbeat);
  entries.heartbeats = raw.filter(e => e.isHeartbeat);
  assert.strictEqual(entries.heartbeats.filter(h => h.isView).length, 3);

  const stats = aggregateStats(entries);
  assert.deepStrictEqual(stats.confirmedVisitors, { total: 3, short: 2, shortPercent: 66.7 });
  // Bestehende Zahlen bleiben unverändert: Heartbeats sind keine Seitenaufrufe
  assert.strictEqual(stats.uniqueVisitors, 3);
  assert.strictEqual(stats.humanPageViews, 3);
});

test('Besucher (bestätigt) ohne Heartbeat-Daten = 0', () => {
  const stats = aggregateStats([line('5.5.5.5', '/', 200)].map(parseLogLine));
  assert.deepStrictEqual(stats.confirmedVisitors, { total: 0, short: 0, shortPercent: 0 });
});

test('Traffic-Quellen: eindeutige Besucher pro Quelle, nur gezählte Seitenaufrufe', () => {
  const G = 'https://www.google.com/';
  const ref = (ip, p, status, referrer, time) =>
    `${ip} - - [05/Nov/2026:${time} +0100] "GET ${p} HTTP/1.1" ${status} 100 "${referrer}" "${UA}"`;
  const entries = [
    ref('6.6.6.1', '/playlist_generator/app', 301, G, '10:00:00'), // Weiterleitung: zählt nicht
    ref('6.6.6.1', '/playlist_generator/', 200, G, '10:00:01'),
    ref('6.6.6.1', '/playlist_generator/', 200, G, '10:05:00'),     // Neuladen: gleicher Besucher
    ref('6.6.6.2', '/texteditor/', 200, G, '10:01:00'),
    ref('6.6.6.3', '/gibtsnicht', 404, G, '10:02:00'),              // Fehlerseite: zählt nicht
    ref('6.6.6.4', '/', 200, 'https://www.bing.com/', '10:03:00'),
    ref('6.6.6.5', '/', 200, 'https://kodinitools.com/blog/', '10:04:00') // intern
  ].map(parseLogLine);
  const stats = aggregateStats(entries);
  assert.deepStrictEqual(stats.topReferrers, { 'www.google.com': 2, 'www.bing.com': 1 });
});

test('manifest.webmanifest ist ein Asset, kein Seitenaufruf', () => {
  const e = parseLogLine(line('7.7.7.7', '/playlist_generator/manifest.webmanifest', 200));
  assert.strictEqual(e.isPageView, false);
});

test('Traffic (Bytes) zählt nur menschliche Anfragen, Bot-Bytes separat', () => {
  const big = (ip, ua, bytes) =>
    `${ip} - - [05/Nov/2026:10:00:00 +0100] "GET / HTTP/1.1" 200 ${bytes} "-" "${ua}"`;
  const entries = [
    big('8.8.8.1', UA, 1000),
    big('8.8.8.2', 'Mozilla/5.0 (compatible; Googlebot/2.1)', 5000),
    big('8.8.8.3', 'Lighthouse', 7000)
  ].map(parseLogLine);
  const stats = aggregateStats(entries);
  assert.strictEqual(stats.totalBytes, 1000);
  assert.strictEqual(stats.botBytes, 12000);
});

// Bot-Schwarm: ein UA von vielen IPs, (fast) keine mit Heartbeat-/Ansichts-Meldung
const SWARM_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
const hhmm = i => `${String(8 + (i % 12)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`;
function swarmDay({ swarmIps = 25, swarmWithJs = 0, jsVisitors = 12 } = {}) {
  const raw = [], hb = [];
  for (let i = 0; i < swarmIps; i++) {
    const ip = `9.1.${i}.1`;
    raw.push(line(ip, `/seite-${i % 7}/`, 200, SWARM_UA, hhmm(i)));
    raw.push(line(ip, '/assets/app.css', 200, SWARM_UA, hhmm(i))); // lädt Assets: Spike/Cloaked greifen nicht
    if (i < swarmWithJs) hb.push(line(ip, '/__kt_hb?v=1&t=1', 204, SWARM_UA, hhmm(i)));
  }
  for (let i = 0; i < jsVisitors; i++) {
    const ip = `9.2.${i}.1`;
    raw.push(line(ip, '/texteditor/', 200, UA, hhmm(i)));
    hb.push(line(ip, '/__kt_hb?v=1&t=1', 204, UA, hhmm(i)));
  }
  const entries = raw.map(parseLogLine);
  entries.heartbeats = hb.map(parseLogLine);
  return entries;
}

test('Schwarm: ein UA von vielen IPs ohne JavaScript zählt nicht als Besucher', () => {
  const entries = swarmDay();
  const summary = detectBehavioralBots(entries);
  assert.strictEqual(summary.swarmIps, 25);
  assert.deepStrictEqual(summary.swarmUserAgents, [SWARM_UA]);
  const stats = aggregateStats(entries);
  assert.strictEqual(stats.uniqueVisitors, 12); // nur die Besucher mit Meldung
  assert.ok(entries.filter(e => e.userAgent === SWARM_UA).every(e => e.botName === 'swarm' && !e.isPageView));
});

test('Schwarm: IPs desselben UAs MIT Meldung zählen weiter', () => {
  const entries = swarmDay({ swarmIps: 40, swarmWithJs: 1 }); // 39/40 = 97,5 % ohne JS
  const summary = detectBehavioralBots(entries);
  assert.strictEqual(summary.swarmIps, 39);
  assert.strictEqual(aggregateStats(entries).uniqueVisitors, 12 + 1);
});

test('Schwarm: echter Browser-UA mit nennenswertem JS-Anteil bleibt unangetastet', () => {
  const entries = swarmDay({ swarmIps: 40, swarmWithJs: 4 }); // nur 90 % ohne JS
  assert.strictEqual(detectBehavioralBots(entries).swarmIps, 0);
  assert.strictEqual(aggregateStats(entries).uniqueVisitors, 40 + 12);
});

test('Schwarm: unter 20 IPs pro UA wird nichts markiert', () => {
  const entries = swarmDay({ swarmIps: 19 });
  assert.strictEqual(detectBehavioralBots(entries).swarmIps, 0);
});

test('Schwarm: ohne aktives Heartbeat-Skript (keine Meldungen am Tag) wird nichts markiert', () => {
  const entries = swarmDay({ jsVisitors: 0 });
  entries.heartbeats = [];
  assert.strictEqual(detectBehavioralBots(entries).swarmIps, 0);
  assert.strictEqual(aggregateStats(entries).uniqueVisitors, 25);
});
