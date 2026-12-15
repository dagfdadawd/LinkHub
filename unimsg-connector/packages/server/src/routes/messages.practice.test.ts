/** 从空账号走到跨平台演练闭环。真实连接器、全局规则和云端分析一律为禁止调用的探针。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Platform, isPracticeMessage, isSimulatedMessage, type UnifiedMessage } from '@unimsg/shared';
import { createApp } from '../app';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { sentBox } from '../connectors/base';
import { LlmService } from '../services/llm';
import { OcrService } from '../services/ocr';
import { RateLimiter } from '../services/rateLimiter';
import { MessageService } from '../services/message';
import { UserStore } from '../services/users';
import { resetAuthRateLimit, setUserStore } from './auth';
import { scopedExternalId } from '../services/platformAccountIsolation';

test('演练标记：兼容旧的带账号前缀的练习行，忽略普通模拟、真实身份和普通平台 ID', () => {
  const old = { externalId: 'practice:0123456789abcdef01234567:dingtalk', platform: Platform.DINGTALK };
  for (const externalId of [old.externalId, scopedExternalId('A', old.externalId)]) {
    const legacy = { ...old, externalId };
    assert.equal(isPracticeMessage(legacy), true);
    assert.equal(isSimulatedMessage(legacy), true);
    assert.equal(isPracticeMessage({ ...legacy, receivedMode: 'real' }), false);
    assert.equal(isPracticeMessage({ ...legacy, practice: true, receivedMode: 'real' }), false);
    assert.equal(isSimulatedMessage({ ...legacy, receivedMode: 'real' }), false);
    assert.equal(isPracticeMessage({ ...legacy, receivedAs: 'user' }), false);
    assert.equal(isPracticeMessage({ ...legacy, practice: false }), false);
  }
  assert.equal(isPracticeMessage({ externalId: 'practice:compose:deadbeef', receivedMode: 'mock' }), true);
  assert.equal(isPracticeMessage({ externalId: scopedExternalId('B', 'practice:typed:example123'), receivedMode: 'mock' }), true);
  assert.equal(isPracticeMessage({ externalId: 'practice:meeting-id' }), false);
  assert.equal(isPracticeMessage({ externalId: 'dingtalk:practice:meeting-id', receivedMode: 'mock' }), false);
  assert.equal(isPracticeMessage({ externalId: 'demo_dingtalk_1', receivedMode: 'mock' }), false);
  assert.equal(isPracticeMessage({ externalId: 'new-format', practice: true, receivedMode: 'mock' }), true);
});

for (const isolated of [false, true]) {
  test(`${isolated ? '共享隔离版' : '本机非机主'}：零凭据两账号收、回、转、办，演练内容不出端`, async (t) => {
    const previous = process.env.LINKHUB_ACCOUNT_ISOLATION;
    process.env.LINKHUB_ACCOUNT_ISOLATION = String(isolated);
    t.after(() => {
      if (previous === undefined) delete process.env.LINKHUB_ACCOUNT_ISOLATION;
      else process.env.LINKHUB_ACCOUNT_ISOLATION = previous;
    });
    setUserStore(new UserStore({ persist: false }));
    resetAuthRateLimit();
    let externalCalls = 0;
    const forbidden = async () => { externalCalls++; throw new Error('演练不允许外发和云端分析'); };
    const llm = new LlmService({ mode: 'mock' });
    llm.analyze = forbidden;
    const ocr = new OcrService();
    ocr.recognize = forbidden;
    const ports = { ...connectors };
    for (const p of Object.values(Platform)) ports[p] = { ...connectors[p], send: forbidden };
    const mockCount = () => Object.values(sentBox).reduce((n, queue) => n + queue.length, 0);
    const initialCount = mockCount();
    const svc = new MessageService(new InMemoryRepository(''), ports, llm, ocr, new RateLimiter(0, 1),
      () => {}, { match() { externalCalls++; return undefined; }, recordHit() { externalCalls++; return undefined; } });
    const server = createServer(createApp(svc));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    async function post(path: string, token: string, body: object = {}, expected = 201) {
      const response = await fetch(base + path, { method: 'POST', body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) } });
      const json = await response.json() as { data: { token: string; traceId: string; ids: string[] }; taskId: string; error?: string;
        llm?: { mode: string; providerLabel: string; reason: string } };
      assert.equal(response.status, expected, path + ': ' + (json.error ?? 'unexpected status'));
      return json;
    }
    async function list(token: string) {
      const res = await fetch(base + '/messages', { headers: { authorization: 'Bearer ' + token } });
      assert.equal(res.status, 200);
      return (await res.json() as { data: UnifiedMessage[] }).data;
    }
    const a = (await post('/auth/register', '', { username: 'exercise-first', password: 'local-example-1' })).data.token;
    const b = (await post('/auth/register', '', { username: 'exercise-second', password: 'local-example-2' })).data.token;
    const started = (await post('/messages/practice', b)).data;
    assert.equal(started.ids.length, 2);
    assert.equal(started.traceId, started.ids[1]);
    assert.deepEqual((await post('/messages/practice', b)).data, started);
    assert.equal((await list(a)).length, 0);
    const initial = await list(b);
    const request = initial.find(m => m.traceId === started.traceId)!;
    const schedule = initial.find(m => m.traceId === started.ids[0])!;
    assert.equal(request.sender.name, '陈老师');
    assert.equal(schedule.platform, Platform.DINGTALK);
    assert.match(schedule.body, /B302.*13:30.*投影仪.*麦克风/);
    assert.ok(initial.every(m => m.practice && m.receivedMode === 'mock' && isPracticeMessage(m)));
    assert.equal(schedule.externalId.startsWith('lh-owner-v1:'), isolated);
    const other = (await post('/messages/practice', a)).data;
    const otherTarget = (await list(a)).find(m => m.traceId === other.ids[0])!.conversation!;
    const forward = '/messages/' + started.traceId + '/forward';
    await post(forward, b, { platform: 'dingtalk', conversationId: otherTarget.id }, isolated ? 400 : 403);
    await post(forward, b, { platform: 'dingtalk', conversationId: 'not-a-practice-contact' }, isolated ? 400 : 403);
    if (!isolated) {
      await post('/messages/compose', b, { platform: 'dingtalk', conversationId: 'ordinary', text: '测试' }, 403);
    }
    const sent = await post(forward, b, { platform: 'dingtalk', conversationId: schedule.conversation!.id,
      conversationTitle: '不应覆盖已有会话名', note: '请确认' }, 202);
    const ask = '/messages/' + started.traceId;
    const analysis = await post(ask + '/reanalyze', b, {}, 200);
    assert.equal(analysis.llm?.mode, 'mock');
    assert.equal(analysis.llm?.providerLabel, '本地规则');
    assert.match(analysis.llm?.reason ?? '', /无需配置/);
    await post(ask + '/todo', b, { todo: { title: '电话确认' } }, 200);
    await post(ask + '/reply', b, { text: '演练答复', identity: 'user' }, 202);
    await post(ask + '/done', b, {}, 200);
    for (let attempt = 0; attempt < 25 && (!svc.get(sent.taskId)?.delivery || !svc.get(started.traceId)?.delivery); attempt++) {
      await delay(10);
    }
    const own = await list(b);
    const receipt = own.find(m => m.traceId === started.traceId)!;
    const forwarded = own.find(m => m.traceId === sent.taskId)!;
    assert.equal(receipt.delivery?.mode, 'mock');
    assert.equal(receipt.replies?.[0]?.text, '演练答复');
    assert.equal(receipt.replies?.[0]?.identity, undefined);
    const log = svc.getLoopLog(started.traceId);
    assert.ok(log.some(row => row.event === 'sent' && row.detail?.includes('模拟发送')));
    assert.ok(!log.some(row => row.detail?.includes('指定发送身份')));
    assert.equal(receipt.type, 'todo');
    assert.equal(receipt.todoTitle, '电话确认');
    assert.equal(receipt.done, true);
    assert.equal(forwarded.conversation?.title, schedule.conversation?.title);
    assert.equal(forwarded.delivery?.mode, 'mock');
    assert.equal(forwarded.practice, true);
    assert.ok(own.every(m => isPracticeMessage(m)));
    assert.equal(own.length, 3);
    const others = await list(a);
    assert.equal(others.length, 2);
    assert.ok(others.every(m => !m.done && !m.reply && !own.some(x => x.traceId === m.traceId)));
    assert.equal(mockCount(), initialCount);
    assert.equal(externalCalls, 0);
  });
}
