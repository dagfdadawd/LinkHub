// Exercise a fresh production deployment with mock platforms and a disposable data volume.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const [origin = 'http://127.0.0.1:3001', phase = 'write'] = process.argv.slice(2);
const base = new URL(origin);
assert.equal(base.hostname, '127.0.0.1', 'Run against a disposable local deployment');
assert.ok(phase === 'write' || phase === 'verify', 'Use write before restart and verify after restart');

const account = { username: 'deployment_smoke', password: 'LinkHub-smoke-fixture-2026!' };
const replyText = 'Deployment smoke reply';
const todo = { title: '核对比赛演示材料', dueAt: '2026-12-20T09:00:00.000Z' };
const file = Buffer.from('LinkHub deployment fixture\n');
const attachment = {
  name: 'linkhub-smoke.txt',
  mimeType: 'text/plain',
  size: file.length,
  contentBase64: file.toString('base64'),
};
const jsonHeaders = { 'Content-Type': 'application/json' };

async function request(path, status, { body, token } = {}) {
  const result = await fetch(new URL(path, base), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...jsonHeaders, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(result.status, status, `${path} returned ${result.status}`);
  return result.json();
}

async function verifyTrace(traceId, token) {
  const trace = await request(`/api/messages/trace/${traceId}`, 200, { token });
  const events = trace.log.map((entry) => entry.event);
  const received = events.indexOf('received');
  let position = events.findIndex((event) => event === 'todo_added' || event === 'todo_updated');
  assert.ok(received >= 0 && position > received, `${traceId} is missing the confirmed todo`);
  for (const event of ['processing', 'replied', 'sent', 'synced', 'done']) {
    position = events.indexOf(event, position + 1);
    assert.notEqual(position, -1, `${traceId} is missing ordered trace event ${event}`);
  }
}

function verifyMessage(message) {
  assert.equal(message.type, 'todo');
  assert.equal(message.todoTitle, todo.title);
  assert.equal(message.dueAt, todo.dueAt);
  assert.equal(message.done, true);
  assert.equal(message.status, 'synced');
  assert.equal(message.delivery.mode, 'mock');
  assert.equal(message.replyAttachments?.[0]?.name, attachment.name);
  assert.equal(message.replyAttachments?.[0]?.contentBase64, undefined);
}

const health = await request('/api/health', 200);
assert.ok(health.ok && Object.values(health.modes).length >= 2);
assert.ok(Object.values(health.modes).every((mode) => mode === 'mock'), 'All platforms must run in mock mode');
const page = await fetch(new URL('/inbox', base), { signal: AbortSignal.timeout(5000) });
assert.equal(page.status, 200);
const html = await page.text();
const script = html.match(/<script\b[^>]*\bsrc="(\/assets\/[^"\s]+\.js)"/i)?.[1];
assert.ok(script, 'SPA should reference the built web bundle');
const asset = await fetch(new URL(script, base), { signal: AbortSignal.timeout(5000) });
assert.equal(asset.status, 200);
assert.match(asset.headers.get('content-type') ?? '', /javascript/i);
await asset.body?.cancel();
await request('/api/messages', 401);
await request('/api/messages', 401, { token: 'dev-token' });
await request('/api/webhook/feishu', 404, { body: {} });

if (phase === 'write') {
  const { data: { token } } = await request('/api/auth/register', 201, { body: account });
  for (const platform of ['feishu', 'dingtalk']) {
    const { data: { traceId } } = await request('/api/messages/demo', 201, { body: { platform }, token });
    assert.ok(traceId, `${platform} fixture must create a message`);
    const path = `/api/messages/${traceId}`;
    const { data: incoming } = await request(path, 200, { token });
    await request(`${path}/todo`, 400, { body: { todo: { dueAt: 'invalid' } }, token });
    const { data: confirmed } = await request(`${path}/todo`, 200, { body: { todo }, token });
    assert.equal(confirmed.body, incoming.body);
    assert.equal(confirmed.status, incoming.status);
    assert.equal(confirmed.done, false);
    await request(`${path}/reply`, 202, { body: { text: replyText, attachments: [attachment] }, token });

    const deadline = Date.now() + 10_000;
    let message;
    do {
      ({ data: message } = await request(path, 200, { token }));
      if (message.status === 'synced' || message.status === 'failed') break;
      await delay(200);
    } while (Date.now() < deadline);
    assert.equal(message.status, 'synced');
    await request(`${path}/done`, 200, { body: {}, token });
    const { data: completed } = await request(path, 200, { token });
    verifyMessage(completed);
    await verifyTrace(traceId, token);
  }
  console.log('Deployment smoke PASS: web assets, login gate and two mock loops with todos and file replies');
} else {
  const { data: { token } } = await request('/api/auth/login', 200, { body: account });
  const { data: messages } = await request('/api/messages', 200, { token });
  for (const platform of ['feishu', 'dingtalk']) {
    const message = messages.find((item) => item.platform === platform && item.reply === replyText);
    assert.ok(message, `${platform} message must survive restart`);
    verifyMessage(message);
    await verifyTrace(message.traceId, token);
  }
  console.log('Deployment smoke PASS: account, messages and trace survived restart');
}
