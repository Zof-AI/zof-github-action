import { openAsBlob } from 'node:fs';
import fsPromises from 'node:fs/promises';
import mobilePath from 'node:path';
import { setTimeout as pollDelay } from 'node:timers/promises';
class MobileError extends Error {
}
const outcomes = {
    passed: { label: 'No issues found', result: 'pass' },
    failed: { label: 'Issues found', result: 'fail' },
    error: { label: "Couldn't check", result: 'unknown' },
    cancelled: { label: "Couldn't check", result: 'unknown' },
};
function safeConsoleUrl(url) {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return !url.username && !url.password && (url.protocol === 'https:' || (local && url.protocol === 'http:'));
}
async function uploadBody() {
    const input = process.env['INPUT_APP-PATH'];
    if (!input || !['.apk', '.aab'].includes(mobilePath.extname(input).toLowerCase())) {
        throw new MobileError('Set app-path to an APK or AAB in the workspace.');
    }
    const workspace = await fsPromises.realpath(process.env.GITHUB_WORKSPACE || '.');
    const file = mobilePath.resolve(workspace, input);
    const relativePath = mobilePath.relative(workspace, file);
    if (relativePath === '..' || relativePath.startsWith('..' + mobilePath.sep) || mobilePath.isAbsolute(relativePath) || await fsPromises.realpath(file) !== file) {
        throw new MobileError('The build must be a regular file inside the workspace.');
    }
    const info = await fsPromises.stat(file);
    if (!info.isFile() || info.size === 0 || info.size > 300_000_000) {
        throw new MobileError('The build must be a non-empty regular APK or AAB of up to 300 MB.');
    }
    const body = new FormData();
    body.append('file', await openAsBlob(file), mobilePath.basename(file));
    for (const line of (process.env.INPUT_GOALS || '').split(/\r?\n/)) {
        if (line.trim())
            body.append('goal', line.trim());
    }
    return body;
}
function escapeSummaryText(text) {
    return text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/&/g, '&amp;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
async function mobileRequest(url, key, body) {
    const response = await fetch(url, {
        method: body ? 'POST' : 'GET', body, headers: { Authorization: 'Bearer ' + key },
        redirect: 'error', signal: AbortSignal.timeout(body ? 10 * 60_000 : 30_000),
    });
    if (!response.ok) {
        const payload = await response.json().catch(() => null);
        const code = typeof payload?.error === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(payload.error)
            ? ' (' + payload.error + ')' : '';
        throw new MobileError('Zof returned HTTP ' + response.status + code + '.');
    }
    return response.json();
}
async function waitForReport(endpoint, runId, key) {
    for (;;) {
        const report = await mobileRequest(endpoint + '/' + encodeURIComponent(runId), key);
        if (report?.runId !== runId)
            throw new MobileError('The console returned a different run.');
        if (['queued', 'preparing', 'running', 'reporting'].includes(report.status)) {
            await pollDelay(5000);
            continue;
        }
        if (typeof report?.status !== 'string' || !Object.hasOwn(outcomes, report.status) || !Array.isArray(report.findings)
            || !report.findings.every((f) => f && typeof f === 'object' && 'title' in f && typeof f.title === 'string')) {
            throw new MobileError('The console returned an invalid run report.');
        }
        return { status: report.status, titles: report.findings.map((f) => f.title) };
    }
}
export async function mobileTest() {
    let status = 'error';
    let titles = [];
    let link;
    let detail;
    const failOnIssues = process.env['INPUT_FAIL-ON-ISSUES'] || 'true';
    try {
        if (!['true', 'false'].includes(failOnIssues))
            throw new MobileError('fail-on-issues must be true or false.');
        const key = process.env.ZOF_API_KEY;
        if (!key?.trim())
            throw new MobileError('Set ZOF_API_KEY to the company CI credential.');
        const consoleUrl = new URL(process.env.ZOF_CONSOLE_URL || 'https://console.zof.ai');
        if (!safeConsoleUrl(consoleUrl))
            throw new MobileError('Use an HTTPS Zof console URL, or HTTP on loopback for local testing.');
        const endpoint = consoleUrl.origin + '/api/v1/mobile-tests';
        const created = await mobileRequest(endpoint, key, await uploadBody());
        if (typeof created?.runId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(created.runId) || !created.url || typeof created.url !== 'string') {
            throw new MobileError('The console returned an invalid run reference.');
        }
        const consoleLink = new URL(created.url, consoleUrl.origin);
        if (!safeConsoleUrl(consoleLink) || consoleLink.pathname !== '/mobile-tests/' + created.runId || consoleLink.search || consoleLink.hash) {
            throw new MobileError('The console returned an invalid run link.');
        }
        link = consoleLink.href;
        console.log('Zof mobile test: ' + link);
        ({ status, titles } = await waitForReport(endpoint, created.runId, key));
    }
    catch (error) {
        detail = error instanceof MobileError ? error.message : 'Check the build path and connectivity to the Zof console.';
    }
    const { label, result } = outcomes[status];
    const sections = ['## Zof mobile test', '**' + label + '**'];
    if (detail)
        sections.push(detail);
    if (titles.length)
        sections.push('<ul>\n' + titles.map(title => '<li>' + escapeSummaryText(title) + '</li>').join('\n') + '\n</ul>');
    if (link)
        sections.push('<a href="' + escapeSummaryText(link) + '">Open run in Zof</a>');
    console.log(label + (detail ? '. ' + detail : ''));
    const exitCode = result === 'unknown' ? 2 : result === 'fail' && failOnIssues === 'true' ? 1 : 0;
    return { result, summary: sections.join('\n\n') + '\n', exitCode };
}
