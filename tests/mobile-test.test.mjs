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

async function run(t, { status, fail = 'true', unauthorized = false, pending = false, extension = 'apk', returnedId = 'mobile-123', displayOrigin = '' }) {
  const dir = await mkdtemp(join(tmpdir(), 'zof-mobile-action-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const appName = 'sample build.' + extension;
  const contents = Buffer.from('PK\x03\x04synthetic app');
  await writeFile(join(dir, appName), contents);
  for (const name of ['output', 'summary']) await writeFile(join(dir, name), '');
  const requests = [];
  const server = createServer(async (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.setHeader('Content-Type', 'application/json');
    if (unauthorized) {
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
  if (!unauthorized) {
    assert.deepEqual(requests[0].slice(3), [appName, contents, ['goal one', 'goal two']]);
    assert.ok(requests.length >= 2);
    assert.deepEqual(requests.slice(1), Array(requests.length - 1).fill(['GET', '/api/v1/mobile-tests/mobile-123', 'Bearer ' + marker]));
    assert.ok(summary.includes((displayOrigin || origin) + '/mobile-tests/mobile-123'));
  }
  return { code, summary, output, log };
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
