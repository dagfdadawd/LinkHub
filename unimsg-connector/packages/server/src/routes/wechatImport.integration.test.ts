/**
 * 只在临时回环端口上运行：真实 LinkHub 登录、导入、webhook 和列表接口 + 合成的微信桥。
 * 不读微信、不访问系统剪贴板，不调用真实外部服务或发送消息。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Platform } from '@unimsg/shared';
import { createApp } from '../app';
import { config } from '../config';
import { connectors } from '../connectors/registry';
import { InMemoryRepository } from '../db/repository';
import { LlmService } from '../services/llm';
import { MessageService } from '../services/message';
import { OcrService } from '../services/ocr';
import { RateLimiter } from '../services/rateLimiter';
import { UserStore } from '../services/users';
import { resetAuthRateLimit, setUserStore } from './auth';

async function serve(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

async function call(base: string, path: string, token?: string, input?: unknown) {
  const res = await fetch(base + path, {
    method: input === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
  return { status: res.status, body: await res.json() as any };
}

test('临时双端口：机主导入窗口和手动记录，原会话去重、方向/归属、拒绝成员、无自动外发', async (t) => {
  const oldUrl = config.platforms.wechat.bridgeUrl;
  const oldMode = config.runtime.wechat.mode;
  config.runtime.wechat.mode = 'real';
  config.platforms.wechat.bridgeUrl = 'http://127.0.0.1:1';
  t.after(() => {
    config.platforms.wechat.bridgeUrl = oldUrl;
    config.runtime.wechat.mode = oldMode;
  });
  resetAuthRateLimit();
  setUserStore(new UserStore({ persist: false }));
  const llm = new LlmService({ mode: 'mock' });
  const ocr = new OcrService();
  const calls = { llm: 0, ocr: 0, rules: 0, received: 0 };
  llm.analyze = async () => { calls.llm++; throw new Error('不应自动分析历史聊天'); };
  ocr.recognize = async () => { calls.ocr++; throw new Error('不应自动识别历史附件'); };
  const fixtureConnectors = { ...connectors, wechat: { ...connectors.wechat,
    send: async () => { throw new Error('测试禁止访问真实微信发送路径'); } } };
  const svc = new MessageService(new InMemoryRepository(), fixtureConnectors, llm, ocr, new RateLimiter(3, 5),
    event => { if (event.type === 'message.received') calls.received++; },
    { match: () => { calls.rules++; return undefined; }, recordHit: () => undefined });
  const app = http.createServer(createApp(svc, { corsOrigins: null }));
  const base = await serve(app);
  t.after(() => new Promise<void>((resolve) => app.close(() => resolve())));
  const register = async (username: string) => {
    const registered = await call(base, '/api/auth/register', undefined, { username, password: 'only-fixture-891' });
    assert.equal(registered.status, 201);
    return registered.body.data.token as string;
  };
  const owner = await register('wx-fixture-owner');
  const other = await register('wx-fixture-other');
  const paths: string[] = [];
  let legacy = false;
  const transcript = '测试甲\n14:01\n已准备\n测试乙\n14:02\n[文件] 样例.txt';
  const excerptText = Array.from({ length: 10 }, (_, i) => '模拟原文-' + i).join('\n');
  let excerpt = false;
  const bridge = http.createServer(async (req, res) => {
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    paths.push(req.url ?? '');
    if (req.url === '/health') return json(200, { ok: true, mode: 'rpa',
      pull: legacy ? { available: true } : { available: true, clipboardText: true, importedHistory: true } });
    const paste = req.url === '/pull/clipboard';
    if ((!paste && req.url !== '/pull') || req.method !== 'POST') return json(404, { error: 'fixture: unexpected path' });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (paste ? 'allowImportedExcerpt' in payload : payload.allowImportedExcerpt !== true) {
      return json(422, { ok: false, error: '摘录权限只能由后端在自动读取时明确设置' });
    }
    if (paste && payload.clipboardText !== transcript) return json(422, { ok: false, error: '缺少昵称、时间或正文' });
    if (!paste && payload.clipboardText !== undefined) return json(409, { ok: false, error: '不得降级读取窗口' });
    if (payload.selfName !== '测试乙' || payload.conversationType !== (paste ? 'group' : 'p2p')) {
      return json(422, { ok: false, error: '聊天类型或本人昵称错误' });
    }
    if (excerpt && !paste) {
      const externalId = 'fixture-raw-text-only';
      const callback = await fetch(base + '/api/webhook/wechat', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-signature': 'dev-rpa' },
        body: JSON.stringify({ externalId, from: '微信原文摘录', senderId: 'wechat-imported-excerpt',
          conversation: payload.conversation, conversationType: payload.conversationType, type: 'text',
          text: excerptText, importedHistory: true, importedExcerpt: true, direction: 'in', at: '2026-12-14T15:01:00Z' }),
      });
      const ack = await callback.json() as { ok: boolean; duplicate: boolean };
      if (!callback.ok || !ack.ok) return json(502, { ok: false, error: '模拟摘录被拒绝' });
      return json(200, { ok: true, conversation: payload.conversation, parsed: 1, forwarded: ack.duplicate ? 0 : 1,
        duplicates: ack.duplicate ? 1 : 0, failed: [], importedExcerpt: true, excerptExternalId: externalId });
    }
    let duplicates = 0;
    for (const [i, sender] of ['测试甲', '测试乙'].entries()) {
      const callback = await fetch(base + '/api/webhook/wechat', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-signature': 'dev-rpa' },
        body: JSON.stringify({
          externalId: 'fixture-wechat-' + payload.conversation + '-' + i, from: sender, senderId: sender,
          conversation: payload.conversation, conversationType: payload.conversationType,
          text: i ? '[文件] 样例.txt' : '已准备', type: i ? 'file' : 'text', importedHistory: true,
          direction: sender === payload.selfName ? 'out' : 'in', at: '2026-12-14T14:0' + (i + 1) + ':00+08:00',
        }),
      });
      const ack = await callback.json() as { ok: boolean; duplicate: boolean };
      if (!callback.ok || !ack.ok) return json(502, { ok: false, error: '测试回调被拒绝' });
      if (ack.duplicate) duplicates++;
    }
    return json(200, { ok: true, conversation: payload.conversation, parsed: 2, forwarded: 2 - duplicates, duplicates, failed: [] });
  });
  config.platforms.wechat.bridgeUrl = await serve(bridge);
  t.after(() => new Promise<void>((resolve) => bridge.close(() => resolve())));
  const capture = '/api/wechat/pull';
  const paste = capture + '/clipboard';
  const input = { conversation: '  测试群  ', conversationType: 'group', selfName: '测试乙', clipboardText: transcript };
  await t.test('权限与长度检查都先于桥调用，空白和缺正文不触发窗口', async () => {
    assert.equal((await call(base, paste, other, input)).status, 403);
    assert.equal((await call(base, paste, owner, { conversation: '测试群' })).status, 422);
    assert.equal((await call(base, capture, owner, { ...input, clipboardText: '  ' })).status, 422);
    assert.equal((await call(base, paste, owner, { ...input, clipboardText: '🟢'.repeat(32_001) })).status, 413);
    assert.deepEqual(paths, []);
  });
  await t.test('旧桥缺少能力声明拒收；不向旧桥发送正文或执行抓取', async () => {
    legacy = true;
    const result = await call(base, paste, owner, input);
    assert.equal(result.status, 409);
    assert.match(result.body.error, /重新启动/);
    assert.deepEqual(paths.splice(0), ['/health']);
    legacy = false;
  });
  await t.test('粘贴原文只走专用路径，群聊入库、同内容重试不产生新增', async () => {
    const first = await call(base, paste, owner, input);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { ok: true, conversation: '测试群', parsed: 2, forwarded: 2, duplicates: 0, failed: [] });
    const repeat = await call(base, capture, owner, input);
    assert.equal(repeat.body.forwarded, 0);
    assert.equal(repeat.body.duplicates, 2);
    assert.deepEqual(paths.splice(0), ['/health', '/pull/clipboard', '/health', '/pull/clipboard']);
  });
  await t.test('窗口路径仍可用，单聊归档、收发方向、实时推送、列表与账号隔离一致', async () => {
    const windowResult = await call(base, capture, owner, { conversation: '测试单聊', selfName: '测试乙' });
    assert.equal(windowResult.body.forwarded, 2);
    assert.deepEqual(paths, ['/pull']);
    const rows = (await call(base, '/api/messages?platform=wechat', owner)).body.data as any[];
    assert.equal(rows.length, 4);
    for (const [name, type] of [['测试群', 'group'], ['测试单聊', 'p2p']]) {
      const messages = rows.filter(m => m.conversation.title === name);
      assert.equal(messages.length, 2);
      assert.ok(messages.every(m => m.platform === Platform.WECHAT && m.conversation.type === type));
      assert.equal(messages.find(m => m.direction === 'in').body, '已准备');
      assert.equal(messages.find(m => m.direction === 'out').sender.name, '测试乙');
    }
    assert.deepEqual((await call(base, '/api/messages', other)).body.data, []);
    assert.deepEqual(calls, { llm: 0, ocr: 0, rules: 0, received: 4 });
  });

  await t.test('十行未分段窗口原文只存一份只读摘录，所有外发、引用、AI 和平台回执均拒绝', async () => {
    excerpt = true;
    const current = { conversation: '测试单聊', selfName: '测试乙' };
    const first = await call(base, capture, owner, current);
    assert.equal(first.body.importedExcerpt, true);
    assert.equal(first.body.forwarded, 1);
    const repeat = await call(base, capture, owner, current);
    assert.equal(repeat.body.duplicates, 1);
    const rows = (await call(base, '/api/messages?platform=wechat', owner)).body.data as any[];
    const stored = rows.find(m => m.externalId === first.body.excerptExternalId);
    assert.equal(rows.length, 5);
    assert.equal(stored.body, excerptText);
    assert.equal(stored.importedExcerpt, true);
    assert.equal(stored.importedHistory, true);
    assert.equal(stored.sender.name, '发送人未知');
    assert.equal(stored.conversation.title, current.conversation);
    assert.match(stored.conversation.id, /^wechat-excerpt:/);
    assert.equal(stored.receivedAs, undefined);
    assert.equal(stored.createdAt, '2026-12-14T15:01:00.000Z');
    assert.equal(stored.intentSource, undefined);
    const prefix = '/api/messages/' + stored.traceId + '/';
    for (const [path, payload] of Object.entries({
      reply: { text: '模拟操作' }, reanalyze: {}, forward: { platform: 'wechat', conversationId: '临时' }, todo: {}, done: {},
    })) {
      const blocked = await call(base, prefix + path, owner, payload);
      assert.equal(blocked.status, 403);
      assert.match(blocked.body.error, /只读/);
    }
    assert.equal((await call(base, prefix + 'reply', other, { text: '模拟操作' })).status, 404);
    const normal = rows.find(m => !m.importedExcerpt && m.direction === 'in');
    await assert.rejects(svc.reply(stored.traceId, '模拟'), /只读/);
    await assert.rejects(svc.reply(normal.traceId, '模拟', [], undefined, undefined, stored.traceId), /只读/);
    await assert.rejects(svc.reanalyze(stored.traceId), /只读/);
    await assert.rejects(svc.forward(stored.traceId, { platform: Platform.WECHAT, conversationId: '临时' }), /只读/);
    await assert.rejects(svc.compose({ platform: Platform.WECHAT, conversationId: stored.conversation.id, text: '模拟' }), /只读/);
    assert.equal((await svc.syncStatus(stored.traceId, 'synced')).applied, false);
    assert.deepEqual(calls, { llm: 0, ocr: 0, rules: 0, received: 5 });
    assert.deepEqual((await call(base, '/api/messages', other)).body.data, []);
  });
});
