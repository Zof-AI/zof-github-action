import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const bundle = resolve('dist/action.cjs');
const marker = 'synthetic-ci-key';
const title = 'Opening settings <b>stops</b> the app';

async function run(t, { status, fail = 'true', unauthorized = false, pending = false, extension = 'apk', returnedId = 'mobile-123', displayOrigin = '', gets = [], timeoutSeconds, failPost = false }) {
  const dir = await mkdtemp(join(tmpdir(), 'zof-mobile-action-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const appName = 'sample build.' + extension;
  const contents = Buffer.from('PK\x03\x04synthetic app');
  await writeFile(join(dir, appName), contents);
  for (const name of ['output', 'summary']) await writeFile(join(dir, name), '');
  const requests = [];
  const times = [];
  const server = createServer(async (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    times.push(Date.now());
    res.setHeader('Content-Type', 'application/json');
    const scripted = req.method === 'GET' ? gets[requests.length - 2] : undefined;
    if (failPost && req.method === 'POST') {
      for await (const _ of req);
      res.writeHead(503).end(JSON.stringify({ error: 'unavailable' }));
    } else if (scripted?.code) {
      res.writeHead(scripted.code, scripted.headers ?? {}).end(JSON.stringify({ error: 'unavailable' }));
    } else if (scripted?.status) {
      res.end(JSON.stringify({ runId: returnedId, status: scripted.status, findings: [] }));
    } else if (unauthorized) {
      res.writeHead(401).end(JSON.stringify({ error: 'unauthorized', detail: marker }));
    } else if (req.method === 'POST') {
      const bytes = [];
      for await (const chunk of req) bytes.push(chunk);
      const form = await new Response(Buffer.concat(bytes), { headers: req.headers }).formData();
      const file = form.get('file');
      requests[0].push(file.name, Buffer.from(await file.arrayBuffer()), form.getAll('goal'));
      res.writeHead(201).end(JSON.stringify({ runId: 'mobile-123', url: displayOrigin + '/mobile-tests/mobile-123' }));
    } else {
      const outcome = pending && requests.length === 2 ? 'running' : status;
      res.end(JSON.stringify({ runId: returnedId, status: outcome, findings: outcome === 'failed' ? [{ title }] : [] }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const child = spawn(process.execPath, [bundle], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
    env: {
      PATH: process.env.PATH, GITHUB_WORKSPACE: dir, INPUT_MODE: 'mobile-test',
      'INPUT_APP-PATH': appName, 'INPUT_FAIL-ON-ISSUES': fail,
      INPUT_GOALS: ' goal one\r\n\r\ngoal two ', ZOF_CONSOLE_URL: origin, ZOF_API_KEY: marker,
      GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      ...(timeoutSeconds === undefined ? {} : { 'INPUT_TIMEOUT-SECONDS': String(timeoutSeconds) }),
    },
  });
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const code = await new Promise((resolve, reject) => {
    child.on('close', resolve);
    child.on('error', reject);
  });
  const summary = await readFile(join(dir, 'summary'), 'utf8');
  const output = await readFile(join(dir, 'output'), 'utf8');
  assert.ok(![log, summary, output].join().includes(marker));
  assert.deepEqual(requests[0].slice(0, 3), ['POST', '/api/v1/mobile-tests', 'Bearer ' + marker]);
  if (!unauthorized && !failPost) {
    assert.deepEqual(requests[0].slice(3), [appName, contents, ['goal one', 'goal two']]);
    assert.ok(requests.length >= 2);
    assert.deepEqual(requests.slice(1), Array(requests.length - 1).fill(['GET', '/api/v1/mobile-tests/mobile-123', 'Bearer ' + marker]));
    assert.ok(summary.includes((displayOrigin || origin) + '/mobile-tests/mobile-123'));
  }
  return { code, summary, output, log, requests, times };
}

test('bundled mobile-test polls a running APK, reports safe finding titles and fails on issues', async t => {
  const result = await run(t, { status: 'failed', pending: true });
  assert.equal(result.code, 1, result.log);
  assert.equal(result.output, 'result=fail\n');
  assert.match(result.summary, /Issues found/);
  assert.match(result.summary, /Opening settings &lt;b&gt;stops&lt;\/b&gt; the app/);
});

test('AAB issues can be advisory while a passing run succeeds', async t => {
  const advisory = await run(t, { status: 'failed', fail: 'false', extension: 'aab' });
  assert.equal(advisory.code, 0, advisory.log);
  assert.match(advisory.summary, /Issues found/);
  const clean = await run(t, { status: 'passed', displayOrigin: 'https://console.example.com' });
  assert.equal(clean.code, 0, clean.log);
  assert.equal(clean.output, 'result=pass\n');
  assert.match(clean.summary, /No issues found/);
});

test('an incomplete run, cancellation or rejected credential fails even in advisory mode', async t => {
  for (const opts of [{ status: 'error' }, { status: 'cancelled' }, { status: 'passed', returnedId: 'wrong' }, { unauthorized: true }]) {
    const result = await run(t, { ...opts, fail: 'false' });
    assert.equal(result.code, 2, result.log);
    assert.equal(result.output, 'result=unknown\n');
    assert.match(result.summary, /Couldn't check/);
    if (opts.unauthorized) assert.match(result.summary, /HTTP 401 \(unauthorized\)/);
  }
});

test('one 503 while polling is retried and the run still reports its result', async t => {
  const result = await run(t, { status: 'passed', gets: [{ code: 503 }] });
  assert.equal(result.code, 0, result.log);
  assert.equal(result.output, 'result=pass\n');
  assert.equal(result.requests.length, 3);
  assert.match(result.summary, /No issues found/);
});

test('a building run is still in progress, not an invalid report', async t => {
  const result = await run(t, { status: 'passed', gets: [{ status: 'building' }] });
  assert.equal(result.code, 0, result.log);
  assert.equal(result.requests.length, 3);
  assert.match(result.summary, /No issues found/);
});

test('persistent 5xx while polling stops after 3 retries with a plain reason', async t => {
  const result = await run(t, { status: 'passed', fail: 'false', gets: Array(10).fill({ code: 502 }) });
  assert.equal(result.code, 2, result.log);
  assert.equal(result.output, 'result=unknown\n');
  assert.equal(result.requests.length, 1 + 4);
  assert.match(result.summary, /Couldn't check/);
  assert.match(result.summary, /HTTP 502 \(unavailable\) after 3 retries\. The run may still be going/);
});

test('a 429 with Retry-After is honoured before the next read', async t => {
  const result = await run(t, { status: 'passed', gets: [{ code: 429, headers: { 'Retry-After': '3' } }] });
  assert.equal(result.code, 0, result.log);
  assert.equal(result.requests.length, 3);
  assert.ok(result.times[2] - result.times[1] >= 2900, 'waited ' + (result.times[2] - result.times[1]) + ' ms');
});

test('a failed upload is never retried', async t => {
  const result = await run(t, { status: 'passed', failPost: true });
  assert.equal(result.code, 2, result.log);
  assert.equal(result.requests.length, 1);
  assert.match(result.summary, /HTTP 503 \(unavailable\)/);
});

test('a run still going at timeout-seconds ends as Couldn\'t check with a plain reason', async t => {
  const result = await run(t, { status: 'running', fail: 'false', timeoutSeconds: 2 });
  assert.equal(result.code, 2, result.log);
  assert.equal(result.output, 'result=unknown\n');
  assert.match(result.summary, /did not finish within 2 seconds/);
});

test('an invalid timeout-seconds is refused before any upload', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zof-mobile-action-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'summary'), '');
  const child = spawn(process.execPath, [bundle], { cwd: dir, timeout: 20000, env: {
    PATH: process.env.PATH, GITHUB_WORKSPACE: dir, INPUT_MODE: 'mobile-test', 'INPUT_TIMEOUT-SECONDS': '0',
    ZOF_API_KEY: marker, GITHUB_STEP_SUMMARY: join(dir, 'summary'),
  } });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 2);
  assert.match(await readFile(join(dir, 'summary'), 'utf8'), /timeout-seconds must be a whole number from 1 to 21600/);
});
