const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { AJAX, startSeeded } = require('./helpers/auth-helpers');

// The Sonarr twin of tests/recent-imports.test.js (D215): same harness, same bounds, with the series and the
// episode embedded. Every value below is generic test data; the stub upstream and every address are on loopback.
const GENERIC_ERROR = { error: 'Recent episode imports unavailable' };
const GATE_401 = { error: 'Authentication required', auth: true };

test('bounded recent episode import proxy contract', async (t) => {
  let lastRequest;
  let upstreamStatus = 200;
  let payload;
  let rawBody;
  let redirect = false;
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    hits += 1;
    lastRequest = { url: new URL(req.url, 'http://localhost'), key: req.headers['x-api-key'] };
    res.writeHead(redirect ? 302 : upstreamStatus, { 'Content-Type': 'application/json', ...(redirect ? { Location: '/leak' } : {}) });
    res.end(rawBody ?? JSON.stringify(payload));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const stub = `http://127.0.0.1:${upstream.address().port}`;
  const sonarrConfig = { sonarr: { url: `${stub}/sonarr/`, apikey: 'fixture-only' } };
  let config = sonarrConfig;
  const app = express();
  let server;
  app.listen = () => { server = http.createServer(app); return server.listen(0, '127.0.0.1'); };
  const factory = () => app;
  Object.assign(factory, express);
  const repo = path.resolve(__dirname, '..');
  vm.runInNewContext(fs.readFileSync(path.join(repo, 'server.js'), 'utf8'), {
    require(name) {
      if (name === 'express') return factory;
      if (name === 'fs') return {
        ...fs,
        existsSync(file) { return file.endsWith('config.json') || fs.existsSync(file); },
        readFileSync(file, ...args) { return file.endsWith('config.json') ? JSON.stringify(config) : fs.readFileSync(file, ...args); },
      };
      return require(name);
    },
    __dirname: repo, process: { env: { PORT: '0' } }, console: { log() {} },
    setInterval, clearInterval, setTimeout, clearTimeout,
  });
  await new Promise(resolve => { const wait = () => (!server ? setImmediate(wait) : server.listening ? resolve() : server.on('listening', resolve)); wait(); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const route = '/api/sonarr/history/recent-imports';

  // One imported episode as Sonarr 4 returns it. The extra fields exist only to prove they are stripped.
  function validRecord() {
    return {
      id: 999, episodeId: 501, seriesId: 41, date: '2026-09-18T12:00:00Z', eventType: 'downloadFolderImported',
      sourceTitle: 'Unused release name', downloadId: 'UNUSED-DOWNLOAD-ID',
      languages: [{ id: 1, name: 'Unused language' }], quality: { quality: { id: 1, name: 'Unused quality' } },
      customFormats: [{ id: 1, name: 'Unused format' }], customFormatScore: 0, qualityCutoffNotMet: false,
      data: { importedPath: '/private/media/show/episode.mkv', droppedPath: '/private/downloads/episode.mkv' },
      episode: { id: 501, seriesId: 41, tvdbId: 9001, episodeFileId: 801, seasonNumber: 2, episodeNumber: 10,
        title: 'Fixture Episode', airDate: '2026-09-17', overview: 'Unused episode overview', hasFile: true, monitored: true },
      series: { id: 41, title: 'Fixture Show', sortTitle: 'fixture show', overview: 'Unused series overview',
        path: '/private/media/show', seasons: [{ seasonNumber: 2, monitored: true }],
        images: [
          { coverType: 'fanart', url: '/MediaCover/41/fanart.jpg', remoteUrl: `${stub}/art/fanart.jpg` },
          { coverType: 'poster', url: '/MediaCover/41/poster.jpg', remoteUrl: `${stub}/art/poster-first.jpg`, extra: 'Unused poster field' },
          { coverType: 'poster', url: '/MediaCover/41/poster-second.jpg', remoteUrl: `${stub}/art/poster-second.jpg` },
        ] },
    };
  }
  function validPage(page = 1) {
    return { page, pageSize: 20, sortKey: 'date', sortDirection: 'descending', totalRecords: 2000, records: [validRecord()] };
  }
  async function validAnswer(response, page = 1) {
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.page, page);
    assert.equal(result.pageSize, 20);
    assert.equal(result.totalRecords, 2000);
    assert.ok(Array.isArray(result.records));
    assert.equal(result.records.length, 1);
    return result;
  }

  await t.test('identify lists sonarrRecentImports, with auth last', async () => {
    const { capabilities } = await (await fetch(base + '/api/arrview/identify')).json();
    assert.ok(capabilities.includes('sonarrRecentImports'));
    assert.equal(capabilities[capabilities.length - 1], 'auth');
    assert.equal(capabilities[capabilities.length - 3], 'sonarrRecentImports');
  });

  await t.test('fixed bounded import query, credentials and base path', async () => {
    payload = validPage(2);
    const response = await fetch(base + route + '?page=2&pageSize=2000&eventType=1&sortDirection=ascending&sortKey=series.sortTitle');
    await validAnswer(response, 2);
    assert.equal(lastRequest.url.pathname, '/sonarr/api/v3/history');
    assert.equal(lastRequest.key, 'fixture-only');
    assert.deepEqual(Object.fromEntries(lastRequest.url.searchParams), {
      page: '2', pageSize: '20', eventType: '3', includeSeries: 'true', includeEpisode: 'true', sortKey: 'date', sortDirection: 'descending',
    });
  });

  await t.test('the whole nested allowlist: envelope, record, episode, series and one poster', async () => {
    payload = validPage();
    const result = await validAnswer(await fetch(base + route));
    assert.deepEqual(Object.keys(result).sort(), ['page', 'pageSize', 'records', 'totalRecords']);
    const [record] = result.records;
    assert.deepEqual(Object.keys(record).sort(), ['date', 'episode', 'episodeId', 'eventType', 'series', 'seriesId']);
    assert.deepEqual(Object.keys(record.episode).sort(),
      ['episodeFileId', 'episodeNumber', 'hasFile', 'id', 'seasonNumber', 'seriesId', 'title']);
    assert.deepEqual(Object.keys(record.series).sort(), ['id', 'images', 'title']);
    assert.deepEqual(record, {
      episodeId: 501, seriesId: 41, date: '2026-09-18T12:00:00Z', eventType: 'downloadFolderImported',
      episode: { id: 501, seriesId: 41, seasonNumber: 2, episodeNumber: 10, title: 'Fixture Episode', hasFile: true, episodeFileId: 801 },
      series: { id: 41, title: 'Fixture Show', images: [
        { coverType: 'poster', url: '/MediaCover/41/poster.jpg', remoteUrl: `${stub}/art/poster-first.jpg` },
      ] },
    });
    assert.equal(record.series.images.length, 1);
    assert.deepEqual(Object.keys(record.series.images[0]).sort(), ['coverType', 'remoteUrl', 'url']);
    assert.equal(record.series.images[0].remoteUrl, `${stub}/art/poster-first.jpg`, 'the first poster is the one kept');
    assert.ok(!('extra' in record.series.images[0]));
  });

  await t.test('never returns paths, release data, overviews, download ids, the key or the fanart', async () => {
    payload = validPage();
    const response = await fetch(base + route);
    assert.equal(response.status, 200);
    const text = await response.text();
    const result = JSON.parse(text);
    assert.equal(result.page, 1);
    assert.ok(Array.isArray(result.records) && result.records.length === 1);
    for (const needle of ['/private', 'Unused', 'overview', 'sourceTitle', '"data"', 'downloadId', 'DOWNLOAD',
      'quality', 'languages', 'customFormats', 'fixture-only', 'fanart', 'path', 'tvdbId', 'seasons']) {
      assert.ok(!text.includes(needle), needle);
    }
  });

  await t.test('rejects invalid, repeated and bracketed pages before upstream', async () => {
    const previousHits = hits;
    for (const query of ['?page=0', '?page=4', '?page=1000', '?page=-1', '?page=1.5', '?page=1&page=2', '?page[0]=1']) {
      const response = await fetch(base + route + query);
      assert.equal(response.status, 400, query);
      assert.deepEqual(await response.json(), { error: 'page must be an integer from 1 to 3' }, query);
    }
    assert.equal(hits, previousHits);
  });

  await t.test('an empty page, a removed series and a removed episode remain valid answers', async () => {
    payload = { page: 1, pageSize: 20, totalRecords: 0, records: [] };
    const empty = await fetch(base + route);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { page: 1, pageSize: 20, totalRecords: 0, records: [] });
    payload = validPage();
    payload.records[0].series = null;
    const noSeries = await validAnswer(await fetch(base + route));
    assert.equal(noSeries.records[0].series, null);
    assert.equal(noSeries.records[0].episode.id, 501);
    payload = validPage();
    payload.records[0].episode = null;
    const noEpisode = await validAnswer(await fetch(base + route));
    assert.equal(noEpisode.records[0].episode, null);
    assert.equal(noEpisode.records[0].series.id, 41);
  });

  await t.test('rejects every invalid page envelope with the generic body', async () => {
    const cases = {
      'wrong page number': { page: 2 },
      'pageSize 2000': { pageSize: 2000 },
      'non-integer pageSize': { pageSize: 1.5 },
      'pageSize below 1': { pageSize: 0 },
      'totalRecords -1': { totalRecords: -1 },
      'non-integer totalRecords': { totalRecords: 1.5 },
      'non-array records': { records: { 0: validRecord() } },
      'totalRecords below records.length': { totalRecords: 0 },
      'empty page before the end': { records: [] },
      '21 records': { records: Array.from({ length: 21 }, validRecord) },
    };
    for (const [label, replacement] of Object.entries(cases)) {
      payload = { ...validPage(), ...replacement };
      const response = await fetch(base + route);
      assert.equal(response.status, 502, label);
      assert.deepEqual(await response.json(), GENERIC_ERROR, label);
    }
  });

  await t.test('rejects oversized streamed and malformed upstream payloads', async () => {
    rawBody = JSON.stringify({ ...validPage(), padding: 'x'.repeat(512 * 1024) });
    const oversized = await fetch(base + route);
    assert.equal(oversized.status, 503);
    assert.deepEqual(await oversized.json(), GENERIC_ERROR);
    rawBody = '{"records":';
    const malformed = await fetch(base + route);
    assert.equal(malformed.status, 503);
    assert.deepEqual(await malformed.json(), GENERIC_ERROR);
    rawBody = undefined;
  });

  await t.test('keeps HTTP errors with a sanitised body, refuses redirects and needs Sonarr set up', async () => {
    payload = { message: 'private path /private/media and fixture-only key' };
    upstreamStatus = 401;
    const unauthorized = await fetch(base + route);
    assert.equal(unauthorized.status, 401);
    assert.equal(await unauthorized.text(), JSON.stringify(GENERIC_ERROR));
    upstreamStatus = 404;
    const missing = await fetch(base + route);
    assert.equal(missing.status, 502, 'Upstream 404 must not look like a missing proxy feature');
    assert.deepEqual(await missing.json(), GENERIC_ERROR);
    upstreamStatus = 500;
    const broken = await fetch(base + route);
    assert.equal(broken.status, 500);
    assert.deepEqual(await broken.json(), GENERIC_ERROR);
    upstreamStatus = 200;
    redirect = true;
    const previousHits = hits;
    const redirected = await fetch(base + route);
    assert.equal(redirected.status, 503);
    assert.deepEqual(await redirected.json(), GENERIC_ERROR);
    assert.equal(hits, previousHits + 1, 'Do not follow redirects with API keys');
    redirect = false;
    config = {};
    const unconfigured = await fetch(base + route);
    assert.equal(unconfigured.status, 503);
    assert.deepEqual(await unconfigured.json(), GENERIC_ERROR);
    config = sonarrConfig;
  });

  await t.test('with the login on: 401 without credentials, the valid page with a session or an app key', async (st) => {
    const s = await startSeeded(st, { config: sonarrConfig });
    payload = validPage();
    upstreamStatus = 200;
    const previousHits = hits;
    const anonymous = await fetch(s.base + route);
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), GATE_401);
    assert.equal(hits, previousHits, 'the gate answers before Sonarr is asked');
    for (const [label, headers] of [['session', { ...AJAX, Cookie: s.seeded.cookie }], ['app key', { 'X-Api-Key': s.seeded.accessKey }]]) {
      const before = hits;
      const response = await fetch(s.base + route, { headers });
      await validAnswer(response);
      assert.equal(hits, before + 1, `${label}: reaches Sonarr`);
      assert.equal(lastRequest.key, 'fixture-only', `${label}: Sonarr gets its own key, never the caller's`);
    }
  });
});
