const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const { startServer, startUpstream } = require('./helpers/server-harness');

// D212: a delete or unmonitor reaches only the Sonarr or Radarr its list came from. Every successful Sonarr and Radarr answer
// carries X-ArrView-Source (a token naming the connection the request used); the nine delete and monitor routes refuse a
// present, different token with 409 source_changed and send nothing upstream. All data here is generic; every address is
// loopback.
const KEY_A = 'fixture-source-key-a-0123456789abcdef';
const KEY_B = 'fixture-source-key-b-fedcba9876543210';
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,64}$/;
const SOURCE = 'x-arrview-source';
const refusal = service => ({
  error: `${service}'s connection changed after this list was loaded, so nothing was changed. Reload and try again.`,
  code: 'source_changed',
});

const SERIES = {
  id: 7, title: 'Fixture Show', monitored: true,
  seasons: [{ seasonNumber: 1, monitored: true }, { seasonNumber: 2, monitored: false }],
};
const EPISODES = [
  { id: 71, seriesId: 7, seasonNumber: 1, episodeNumber: 1, monitored: true },
  { id: 72, seriesId: 7, seasonNumber: 1, episodeNumber: 2, monitored: false },
  { id: 73, seriesId: 7, seasonNumber: 2, episodeNumber: 1, monitored: false },
];

// One Sonarr/Radarr stand-in under a base path. It records every request and answers each route with enough to succeed.
async function startArr(prefix) {
  const hits = [];
  const state = { releaseEmpty: false };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
      hits.push({ method: req.method, path, key: req.headers['x-api-key'] });
      const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const route = `${req.method} ${path}`;
      if (path === '/api/v3/command/99') return send(500, { message: 'Fixture failure' });
      if (req.method === 'DELETE' || req.method === 'PUT') return send(200, {});
      switch (route) {
        case 'GET /api/v3/system/status': return send(200, { version: '4.0.0' });
        case 'GET /api/v3/series': return send(200, [SERIES]);
        case 'GET /api/v3/series/7': return send(200, SERIES);
        case 'GET /api/v3/episode': return send(200, EPISODES);
        case 'GET /api/v3/queue': return send(200, { page: 1, pageSize: 100, totalRecords: 0, records: [] });
        case 'GET /api/v3/calendar': return send(200, []);
        case 'GET /api/v3/history': return send(200, { page: 1, pageSize: 20, totalRecords: 0, records: [] });
        case 'POST /api/v3/command': return send(200, { id: 5 });
        case 'GET /api/v3/command/5': return send(200, { id: 5, status: 'completed' });
        case 'GET /api/v3/release':
          return send(200, state.releaseEmpty ? [] : [{ guid: 'fixture-guid', title: 'Fixture.Release', indexerId: 1 }]);
        case 'POST /api/v3/release': return send(200, {});
        case 'GET /api/v3/series/lookup': case 'GET /api/v3/movie/lookup': return send(200, []);
        case 'GET /api/v3/qualityprofile': case 'GET /api/v3/rootfolder': return send(200, []);
        case 'POST /api/v3/series': return send(200, { id: 8 });
        case 'GET /api/v3/movie': return send(200, [{ id: 9, title: 'Fixture Movie', monitored: true, hasFile: true }]);
        case 'POST /api/v3/movie': return send(200, { id: 10 });
        default: return send(404, { message: 'Not found' });
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { hits, state, origin: `http://127.0.0.1:${server.address().port}`, url: `http://127.0.0.1:${server.address().port}${prefix}`, close: () => server.close() };
}

// An NZBHydra stand-in: caps for the ping, one result for a search.
async function startHydra() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.searchParams.get('t') === 'caps') return res.end(JSON.stringify({ caps: {}, server: {} }));
    res.end(JSON.stringify({ channel: { item: [{ title: 'Fixture Hydra Result', link: 'http://127.0.0.1:9/fixture.nzb', guid: 'fixture-hydra-guid' }] } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

// The nine guarded routes, each with a valid request and the upstream requests it makes today, in order.
const NINE = [
  { service: 'Sonarr', method: 'DELETE', url: '/api/sonarr/episodefile/101', bad: '/api/sonarr/episodefile/x',
    upstream: ['DELETE /api/v3/episodefile/101'] },
  { service: 'Sonarr', method: 'PUT', url: '/api/sonarr/episode/monitor', body: { episodeIds: [71], monitored: false },
    badBody: { episodeIds: 'x', monitored: false }, upstream: ['PUT /api/v3/episode/monitor'] },
  { service: 'Sonarr', method: 'PUT', url: '/api/sonarr/series/7', body: { monitored: false }, bad: '/api/sonarr/series/x',
    upstream: ['GET /api/v3/series/7', 'PUT /api/v3/series/7'] },
  { service: 'Sonarr', method: 'PUT', url: '/api/sonarr/series/7/season/1', body: { monitored: false },
    bad: '/api/sonarr/series/x/season/1',
    upstream: ['GET /api/v3/series/7', 'PUT /api/v3/series/7', 'GET /api/v3/episode', 'PUT /api/v3/episode/monitor'] },
  { service: 'Sonarr', method: 'PUT', url: '/api/sonarr/series/7/seasons', body: { monitored: true },
    bad: '/api/sonarr/series/x/seasons',
    upstream: ['GET /api/v3/series/7', 'PUT /api/v3/series/7', 'GET /api/v3/episode', 'PUT /api/v3/episode/monitor'] },
  { service: 'Sonarr', method: 'DELETE', url: '/api/sonarr/series/7?deleteFiles=true', bad: '/api/sonarr/series/x',
    upstream: ['DELETE /api/v3/series/7'] },
  { service: 'Radarr', method: 'DELETE', url: '/api/radarr/moviefile/201', bad: '/api/radarr/moviefile/x',
    upstream: ['DELETE /api/v3/moviefile/201'] },
  { service: 'Radarr', method: 'DELETE', url: '/api/radarr/movie/9?deleteFiles=true', bad: '/api/radarr/movie/x',
    upstream: ['DELETE /api/v3/movie/9'] },
  { service: 'Radarr', method: 'PUT', url: '/api/radarr/movie/monitor', body: { movieIds: [9], monitored: false },
    badBody: { movieIds: 'x', monitored: false }, upstream: ['PUT /api/v3/movie/editor'] },
];

const SONARR_ADD = { tvdbId: 1001, title: 'Fixture Show', qualityProfileId: 1, rootFolderPath: '/fixture/tv', monitored: true,
  addOptions: { monitor: 'all', searchForMissingEpisodes: false } };
const RADARR_ADD = { tmdbId: 2001, title: 'Fixture Movie', qualityProfileId: 1, rootFolderPath: '/fixture/movies', monitored: true,
  addOptions: { searchForMovie: false } };
const WINDOW = 'start=2026-01-01T00:00:00Z&end=2026-01-10T00:00:00Z';

// Every successful Sonarr and Radarr route outside the nine, with a valid request (the nine are covered below).
const READS = [
  ['Sonarr', 'GET', '/api/sonarr/ping'], ['Sonarr', 'GET', '/api/sonarr/series'], ['Sonarr', 'GET', '/api/sonarr/queue'],
  ['Sonarr', 'GET', `/api/sonarr/calendar?${WINDOW}`], ['Sonarr', 'GET', '/api/sonarr/series/7/episodes'],
  ['Sonarr', 'POST', '/api/sonarr/command', { name: 'SeriesSearch', seriesId: 7 }], ['Sonarr', 'GET', '/api/sonarr/command/5'],
  ['Sonarr', 'GET', '/api/sonarr/release?episodeId=71'], ['Sonarr', 'POST', '/api/sonarr/release', { guid: 'fixture-guid', indexerId: 1 }],
  ['Sonarr', 'GET', '/api/sonarr/lookup?term=fixture'], ['Sonarr', 'GET', '/api/sonarr/qualityprofiles'],
  ['Sonarr', 'GET', '/api/sonarr/rootfolders'], ['Sonarr', 'POST', '/api/sonarr/series', SONARR_ADD],
  ['Sonarr', 'GET', '/api/sonarr/history/recent-imports'],
  ['Radarr', 'GET', '/api/radarr/ping'], ['Radarr', 'GET', '/api/radarr/movies'], ['Radarr', 'GET', '/api/radarr/queue'],
  ['Radarr', 'GET', `/api/radarr/calendar?${WINDOW}`], ['Radarr', 'GET', '/api/radarr/history/recent-imports'],
  ['Radarr', 'POST', '/api/radarr/command', { name: 'MoviesSearch', movieIds: [9] }],
  ['Radarr', 'GET', '/api/radarr/release?movieId=9'], ['Radarr', 'POST', '/api/radarr/release', { guid: 'fixture-guid', indexerId: 1 }],
  ['Radarr', 'GET', '/api/radarr/lookup?term=fixture'], ['Radarr', 'GET', '/api/radarr/qualityprofiles'],
  ['Radarr', 'GET', '/api/radarr/rootfolders'], ['Radarr', 'POST', '/api/radarr/movie', RADARR_ADD],
];

function makeCaller(base, seen) {
  return async (method, url, { body, source } = {}) => {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (source !== undefined) headers['X-ArrView-Source'] = source;
    const response = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    seen.push({ headers: [...response.headers.values()].join('\n'), text });
    let json;
    try { json = JSON.parse(text); } catch (_) { json = undefined; }
    return { status: response.status, source: response.headers.get(SOURCE), json, text };
  };
}

const configFor = (arr, key, extra = {}) => ({
  sonarr: { url: arr.url, apikey: key }, radarr: { url: arr.url, apikey: key }, ...extra,
});

test('X-ArrView-Source and 409 source_changed (D212)', async (t) => {
  const a = await startArr('/stub-a');
  const b = await startArr('/stub-b');
  const hydra = await startHydra();
  const sab = await startUpstream();
  t.after(() => { a.close(); b.close(); hydra.close(); sab.close(); });
  const others = { nzbhydra: { url: hydra.url, apikey: 'fixture-hydra-key' }, sabnzbd: { url: `http://127.0.0.1:${sab.port}`, apikey: 'fixture-sab-key' } };
  const baseConfig = configFor(a, KEY_A, others);
  const server = await startServer(t, { config: baseConfig });
  const seen = [];
  const call = makeCaller(server.base, seen);
  const writeConfig = config => fs.writeFileSync(server.configFile, JSON.stringify(config));
  const counts = () => [a.hits.length, b.hits.length];
  const tokenOf = async (service) => (await call('GET', service === 'Sonarr' ? '/api/sonarr/series' : '/api/radarr/movies')).source;

  await t.test('identify lists sourceCheck just before auth, auth last', async () => {
    const { capabilities } = await (await fetch(server.base + '/api/arrview/identify')).json();
    assert.equal(capabilities[capabilities.length - 1], 'auth');
    assert.equal(capabilities[capabilities.length - 2], 'sourceCheck');
    assert.equal(capabilities.filter(c => c === 'sourceCheck').length, 1);
  });

  const tokens = { Sonarr: new Set(), Radarr: new Set() };
  for (const [service, method, url, body] of READS) {
    await t.test(`success header: ${method} ${url}`, async () => {
      const answer = await call(method, url, { body });
      assert.equal(answer.status, 200, answer.text);
      assert.match(answer.source ?? '', TOKEN_SHAPE);
      assert.equal(answer.source.length, 32);
      tokens[service].add(answer.source);
    });
  }

  await t.test('one token for every Sonarr answer, another for every Radarr answer, with the same URL and key', async () => {
    const sonarr = await tokenOf('Sonarr');
    const radarr = await tokenOf('Radarr');
    assert.match(sonarr ?? '', TOKEN_SHAPE);
    assert.match(radarr ?? '', TOKEN_SHAPE);
    assert.notEqual(sonarr, radarr);
    assert.deepEqual([...tokens.Sonarr], [sonarr]);
    assert.deepEqual([...tokens.Radarr], [radarr]);
  });

  await t.test('GET /api/sonarr/release: header on Sonarr\'s own empty answer, none on the NZBHydra fallback', async () => {
    a.state.releaseEmpty = true;
    try {
      const own = await call('GET', '/api/sonarr/release?episodeId=71');
      assert.equal(own.status, 200);
      assert.deepEqual(own.json, []);
      assert.match(own.source ?? '', TOKEN_SHAPE);
      const fallback = await call('GET', '/api/sonarr/release?episodeId=71&seriesTitle=Fixture%20Show&season=1&episode=1');
      assert.equal(fallback.status, 200);
      assert.equal(fallback.json.length, 1);
      assert.equal(fallback.json[0]._source, 'nzbhydra');
      assert.equal(fallback.source, null);
    } finally { a.state.releaseEmpty = false; }
  });

  await t.test('GET /api/radarr/release: header on Radarr\'s own empty answer, none on the NZBHydra fallback', async () => {
    a.state.releaseEmpty = true;
    try {
      const own = await call('GET', '/api/radarr/release?movieId=9');
      assert.equal(own.status, 200);
      assert.deepEqual(own.json, []);
      assert.match(own.source ?? '', TOKEN_SHAPE);
      // Radarr's fallback runs when Radarr found nothing and a title is given (server.js, GET /api/radarr/release).
      const fallback = await call('GET', '/api/radarr/release?movieId=9&title=Fixture%20Movie&year=2020');
      assert.equal(fallback.status, 200);
      assert.equal(fallback.json.length, 1);
      assert.equal(fallback.json[0]._source, 'nzbhydra');
      assert.equal(fallback.source, null);
    } finally { a.state.releaseEmpty = false; }
  });

  await t.test('error answers and the other services carry no header', async () => {
    assert.match((await call('GET', '/api/sonarr/series')).source ?? '', TOKEN_SHAPE);
    const invalid = await call('GET', '/api/sonarr/series/x/episodes');
    assert.equal(invalid.status, 400);
    assert.equal(invalid.source, null);
    const failed = await call('GET', '/api/sonarr/command/99');
    assert.equal(failed.status, 500);
    assert.equal(failed.source, null);
    const sabPing = await call('GET', '/api/sabnzbd/ping');
    assert.equal(sabPing.status, 200, sabPing.text);
    assert.equal(sabPing.source, null);
    const hydraPing = await call('GET', '/api/nzbhydra/ping');
    assert.equal(hydraPing.status, 200, hydraPing.text);
    assert.equal(hydraPing.source, null);
    const configAnswer = await call('GET', '/api/config');
    assert.equal(configAnswer.source, null);
  });

  for (const route of NINE) {
    const label = `${route.method} ${route.url}`;
    const own = () => tokenOf(route.service);
    const other = () => tokenOf(route.service === 'Sonarr' ? 'Radarr' : 'Sonarr');

    const expectSuccess = async (source) => {
      const before = a.hits.length;
      const bBefore = b.hits.length;
      const answer = await call(route.method, route.url, { body: route.body, source });
      const sent = a.hits.slice(before).map(h => `${h.method} ${h.path}`);
      assert.equal(b.hits.length, bBefore);
      assert.equal(answer.status, 200, answer.text);
      assert.deepEqual(sent, route.upstream);
      assert.match(answer.source ?? '', TOKEN_SHAPE);
      assert.equal(answer.source, await own());
      return answer.json;
    };

    await t.test(`${label}: no header, as today`, async () => {
      await expectSuccess(undefined);
    });

    await t.test(`${label}: the matching header behaves as no header`, async () => {
      const without = await expectSuccess(undefined);
      const token = await own();
      assert.match(token ?? '', TOKEN_SHAPE);
      const withToken = await expectSuccess(token);
      assert.deepEqual(withToken, without);
    });

    await t.test(`${label}: another connection's token is refused with 409 and nothing upstream`, async () => {
      const token = await other();
      assert.match(token ?? '', TOKEN_SHAPE);
      const before = counts();
      const answer = await call(route.method, route.url, { body: route.body, source: token });
      assert.equal(answer.status, 409, answer.text);
      assert.deepEqual(answer.json, refusal(route.service));
      assert.equal(answer.text, JSON.stringify(refusal(route.service)));
      assert.equal(answer.source, null);
      assert.deepEqual(counts(), before);

      // The existing input checks still answer first, and an unconfigured service still answers its 503; nothing is sent.
      const invalid = await call(route.method, route.bad || route.url, { body: route.badBody || route.body, source: token });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.source, null);
      writeConfig(others);
      try {
        const unconfigured = await call(route.method, route.url, { body: route.body, source: token });
        assert.equal(unconfigured.status, 503);
        assert.deepEqual(unconfigured.json, { error: `${route.service} not configured` });
      } finally { writeConfig(baseConfig); }
      assert.deepEqual(counts(), before);
    });

    await t.test(`${label}: an empty header is present and refused`, async () => {
      assert.match((await own()) ?? '', TOKEN_SHAPE);
      const before = counts();
      const answer = await call(route.method, route.url, { body: route.body, source: '' });
      assert.equal(answer.status, 409, answer.text);
      assert.deepEqual(answer.json, refusal(route.service));
      assert.equal(answer.source, null);
      assert.deepEqual(counts(), before);
    });
  }

  await t.test('the token follows the key and the URL, returns with them, and reveals neither', async () => {
    const first = { Sonarr: await tokenOf('Sonarr'), Radarr: await tokenOf('Radarr') };
    assert.match(first.Sonarr ?? '', TOKEN_SHAPE);
    try {
      writeConfig(configFor(a, KEY_B, others));
      const keyChanged = { Sonarr: await tokenOf('Sonarr'), Radarr: await tokenOf('Radarr') };
      assert.notEqual(keyChanged.Sonarr, first.Sonarr);
      assert.notEqual(keyChanged.Radarr, first.Radarr);
      writeConfig(configFor(b, KEY_B, others));
      const urlChanged = { Sonarr: await tokenOf('Sonarr'), Radarr: await tokenOf('Radarr') };
      assert.notEqual(urlChanged.Sonarr, keyChanged.Sonarr);
      assert.notEqual(urlChanged.Radarr, keyChanged.Radarr);
      assert.notEqual(urlChanged.Sonarr, first.Sonarr);
      // A trailing slash is the same connection. Asked through the queue route, which strips the slash before calling upstream
      // (GET /api/sonarr/series does not, so the stub would not find its path; that route is unchanged by D212).
      writeConfig(configFor({ url: `${b.url}/` }, KEY_B, others));
      const queue = await call('GET', '/api/sonarr/queue');
      assert.equal(queue.status, 200, queue.text);
      assert.equal(queue.source, urlChanged.Sonarr);
      // Only Sonarr changes: Radarr's token stays.
      writeConfig({ ...configFor(b, KEY_B, others), sonarr: { url: a.url, apikey: KEY_A } });
      assert.equal(await tokenOf('Sonarr'), first.Sonarr);
      assert.equal(await tokenOf('Radarr'), urlChanged.Radarr);
      // A delete sent with the token from before the change is refused and reaches neither stub.
      const before = counts();
      const stale = await call('DELETE', '/api/radarr/moviefile/201', { source: first.Radarr });
      assert.equal(stale.status, 409);
      assert.deepEqual(stale.json, refusal('Radarr'));
      const staleSonarr = await call('DELETE', '/api/sonarr/episodefile/101', { source: keyChanged.Sonarr });
      assert.equal(staleSonarr.status, 409);
      assert.deepEqual(staleSonarr.json, refusal('Sonarr'));
      assert.deepEqual(counts(), before);
    } finally { writeConfig(baseConfig); }
    assert.equal(await tokenOf('Sonarr'), first.Sonarr);
    assert.equal(await tokenOf('Radarr'), first.Radarr);

    const allTokens = new Set(seen.flatMap(s => s.headers.split('\n')).filter(v => TOKEN_SHAPE.test(v) && v.length === 32));
    assert.ok(allTokens.size >= 4);
    for (const token of allTokens) {
      for (const secret of [KEY_A, KEY_B, KEY_A.slice(0, 16), KEY_B.slice(0, 16), a.origin.slice(7), b.origin.slice(7),
        '127.0.0.1', '/stub-a', '/stub-b', 'stub-a', 'stub-b']) {
        assert.ok(!token.includes(secret), 'a token contains its URL or key');
      }
    }
    for (const { headers, text } of seen) {
      for (const key of [KEY_A, KEY_B]) {
        assert.ok(!headers.includes(key), 'a response header holds an API key');
        assert.ok(!text.includes(key), 'a response body holds an API key');
      }
    }
    for (const line of server.logs) {
      assert.ok(!line.includes(KEY_A) && !line.includes(KEY_B), 'a log line holds an API key');
    }
  });
});

test('the token comes from the same config read as the upstream call (alternating config)', async (t) => {
  const a = await startArr('/stub-a');
  const b = await startArr('/stub-b');
  t.after(() => { a.close(); b.close(); });
  const configA = configFor(a, KEY_A);
  const configB = configFor(b, KEY_B);

  // The tokens of A and B, read from a server that sees only one of them at a time.
  const steady = await startServer(t, { config: configA });
  const steadyCall = makeCaller(steady.base, []);
  const tokenA = (await steadyCall('GET', '/api/sonarr/series')).source;
  const radarrA = (await steadyCall('GET', '/api/radarr/movies')).source;
  fs.writeFileSync(steady.configFile, JSON.stringify(configB));
  const tokenB = (await steadyCall('GET', '/api/sonarr/series')).source;
  await steady.close();

  await t.test('each answer carries the token of the stub that served it', async () => {
    assert.match(tokenA ?? '', TOKEN_SHAPE);
    assert.match(tokenB ?? '', TOKEN_SHAPE);
    assert.notEqual(tokenA, tokenB);
    let reads = 0;
    const server = await startServer(t, {
      fsOverrides: realFs => ({
        ...realFs,
        existsSync: file => String(file).endsWith('config.json') || realFs.existsSync(file),
        readFileSync: (file, ...args) => {
          if (!String(file).endsWith('config.json')) return realFs.readFileSync(file, ...args);
          reads += 1;
          return JSON.stringify(reads % 2 ? configA : configB);
        },
      }),
    });
    const call = makeCaller(server.base, []);
    const served = new Set();
    for (let i = 0; i < 4; i++) {
      const before = [a.hits.length, b.hits.length];
      const answer = await call('GET', '/api/sonarr/series');
      assert.equal(answer.status, 200);
      const onA = a.hits.length - before[0];
      const onB = b.hits.length - before[1];
      assert.equal(onA + onB, 1);
      assert.equal(answer.source, onA ? tokenA : tokenB);
      served.add(onA ? 'A' : 'B');
    }
    assert.deepEqual([...served].sort(), ['A', 'B']);

    // Each guarded route, sent twice with A's token: refused with nothing sent, or served entirely by A. B never gets a request.
    const outcomes = new Set();
    for (const route of NINE) {
      for (let i = 0; i < 2; i++) {
        const before = [a.hits.length, b.hits.length];
        const token = route.service === 'Sonarr' ? tokenA : radarrA;
        const answer = await call(route.method, route.url, { body: route.body, source: token });
        assert.equal(b.hits.length, before[1], `${route.url} reached B`);
        if (answer.status === 409) {
          assert.equal(a.hits.length, before[0]);
          assert.deepEqual(answer.json, refusal(route.service));
          outcomes.add(409);
        } else {
          assert.equal(answer.status, 200, answer.text);
          assert.equal(answer.source, token);
          assert.deepEqual(a.hits.slice(before[0]).map(h => `${h.method} ${h.path}`), route.upstream);
          outcomes.add(200);
        }
      }
    }
    assert.deepEqual([...outcomes].sort(), [200, 409]);
  });
});

// A config.json edited by hand can hold the key as a JSON number. Before D212 that worked (axios sends the header as a string),
// so it must keep working: the token is keyed with the same string, and the key never shows in an answer or a log. The number
// is a safe integer, and only runs of 6 or more of its digits are looked for, so a port number cannot match by chance.
// GET /api/config is not asked: it masks only string keys, which predates D212 and is outside this job (reported).
const NUMERIC_KEY = 4096813572046;

test('a numeric apikey in config.json works and never shows in an answer or a log', async (t) => {
  const a = await startArr('/stub-a');
  t.after(() => a.close());
  const server = await startServer(t, { config: configFor(a, NUMERIC_KEY) });
  const seen = [];
  const call = makeCaller(server.base, seen);

  const answers = [];
  const ask = async (method, url, options) => {
    const answer = await call(method, url, options);
    answers.push({ label: `${method} ${url}`, answer });
    return answer;
  };
  const sonarr = await ask('GET', '/api/sonarr/series');
  const radarr = await ask('GET', '/api/radarr/movies');
  for (const [service, method, url, body] of READS) await ask(method, url, { body });
  for (const route of NINE) {
    await ask(route.method, route.url, { body: route.body });
    await ask(route.method, route.url, { body: route.body, source: route.service === 'Sonarr' ? sonarr.source : radarr.source });
  }

  // First: no part of the key in any answer (body or header) or log line.
  const digits = String(NUMERIC_KEY);
  const parts = [];
  for (let length = 6; length <= digits.length; length++) {
    for (let i = 0; i + length <= digits.length; i++) parts.push(digits.slice(i, i + length));
  }
  for (const { headers, text } of seen) {
    for (const part of parts) {
      assert.ok(!text.includes(part), `a response body holds part of the key: ${text}`);
      assert.ok(!headers.includes(part), 'a response header holds part of the key');
    }
  }
  for (const line of server.logs) {
    for (const part of parts) assert.ok(!line.includes(part), `a log line holds part of the key: ${line}`);
  }

  // Then: every request worked, upstream got the key as the string axios sends, and the tokens are those of the same key
  // written as a string (a config that worked before keeps working; a string key keeps its token).
  for (const { label, answer } of answers) {
    assert.equal(answer.status, 200, `${label}: ${answer.text}`);
    assert.match(answer.source ?? '', TOKEN_SHAPE, label);
  }
  assert.ok(a.hits.length > 0);
  assert.ok(a.hits.every(h => h.key === digits));
  fs.writeFileSync(server.configFile, JSON.stringify(configFor(a, digits)));
  assert.equal((await call('GET', '/api/sonarr/series')).source, sonarr.source);
  assert.equal((await call('GET', '/api/radarr/movies')).source, radarr.source);
  assert.notEqual(sonarr.source, radarr.source);
});

test('the token is the same after a restart', async (t) => {
  const a = await startArr('/stub-a');
  t.after(() => a.close());
  const first = await startServer(t, { config: configFor(a, KEY_A) });
  const firstCall = makeCaller(first.base, []);
  const before = { sonarr: (await firstCall('GET', '/api/sonarr/series')).source, radarr: (await firstCall('GET', '/api/radarr/movies')).source };
  await first.close();
  const second = await startServer(t, { root: first.root });
  const secondCall = makeCaller(second.base, []);
  const after = { sonarr: (await secondCall('GET', '/api/sonarr/series')).source, radarr: (await secondCall('GET', '/api/radarr/movies')).source };
  assert.match(before.sonarr ?? '', TOKEN_SHAPE);
  assert.match(before.radarr ?? '', TOKEN_SHAPE);
  assert.deepEqual(after, before);
});
