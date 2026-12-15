import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, MsgStatus } from '@unimsg/shared';
import type { Request } from 'express';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';
import { DesktopAssistant, type DesktopRunner } from './desktop';
import { localDesktopRequest } from '../routes/desktop';

const owner = { userId: 'uOwner' };
const other = { userId: 'uOther' };
const target = { platform: Platform.WECHAT, kind: 'p2p' as const, target: '测试联系人' };

function setup(native?: DesktopRunner) {
  const repo = new InMemoryRepository();
  const svc = new MessageService(repo, connectors, new LlmService(), new OcrService(), new RateLimiter(3, 5), () => {});
  const bridge = new DesktopAssistant(svc, native || (async req => ({
    ok: true, text: req.action === 'name' ? '测试联系人' : '周五 11 点前交周报', running: [Platform.WECHAT],
  })));
  return { bridge, svc, repo };
}

test('桌面助手拒绝公网、转发头和跨网站请求，只放行回环来源', () => {
  const req = (remote = '127.0.0.1', origin = 'http://localhost:3901', extra = {}) => ({
    socket: { localAddress: '127.0.0.1', remoteAddress: remote },
    headers: { host: '127.0.0.1:3901', origin, ...extra },
  }) as unknown as Request;
  assert.equal(localDesktopRequest(req()), true);
  assert.equal(localDesktopRequest(req('::1')), true);
  assert.equal(localDesktopRequest(req('192.0.2.9')), false);
  assert.equal(localDesktopRequest(req(undefined, 'https://demo.example')), false);
  assert.equal(localDesktopRequest(req(undefined, 'null')), false);
  assert.equal(localDesktopRequest(req(undefined, undefined, { 'x-forwarded-for': '127.0.0.1' })), false);
  assert.equal(localDesktopRequest(req(undefined, undefined, { host: 'localhost.demo.example' })), false);
});

test('桌面会话：用户预览、确认导入、粘贴草稿、本人确认。未确认不记录投递，不能调用平台回复', async () => {
  const { bridge, svc, repo } = setup();
  assert.deepEqual((await bridge.act({ action: 'status' }, owner)).running, [Platform.WECHAT]);
  const name = await bridge.act({ ...target, action: 'name' }, owner);
  assert.equal(name.target, '测试联系人');
  const cap = await bridge.act({ ...target, action: 'capture' }, owner);
  assert.equal(repo.list().length, 0);
  await assert.rejects(bridge.act({ action: 'accept', ticket: cap.ticket }, other), /失效/);
  await assert.rejects(bridge.act({ action: 'confirm', ticket: cap.ticket }, owner), /步骤/);
  const result = await bridge.act({ action: 'accept', ticket: cap.ticket, text: '替换正文' }, owner);
  const id = result.traceId!;
  assert.equal(svc.get(id, owner)?.body, '周五 11 点前交周报');
  assert.equal(svc.get(id, owner)?.type, 'todo');
  assert.equal(svc.get(id, other), undefined);
  await assert.rejects(bridge.act({ action: 'accept', ticket: cap.ticket }, owner), /失效/);
  await assert.rejects(svc.reply(id, '不允许通过平台发出', [], undefined, owner), /手动发送/);
  await assert.rejects(svc.reanalyze(id, owner), /云端/);
  await assert.rejects(svc.forward(id, { platform: Platform.DINGTALK }, owner), /不能用平台接口转发/);
  await assert.rejects(svc.changeStatus(id, { status: MsgStatus.SENT, notify: true }, owner), /桌面会话/);
  const compose = { ...target, action: 'paste' as const, text: '收到了', traceId: id };
  await assert.rejects(bridge.act({ ...compose, target: '同名另一人' }, owner), /不一致/);
  const draft = await bridge.act(compose, owner);
  assert.equal(svc.get(id, owner)?.status, MsgStatus.RECEIVED);
  assert.equal(svc.get(id, owner)?.reply, undefined);
  await bridge.act({ action: 'confirm', ticket: draft.ticket }, owner);
  const msg = svc.get(id, owner)!;
  assert.equal(msg.reply, '收到了');
  assert.equal(msg.status, MsgStatus.REPLIED);
  assert.ok(msg.desktop?.confirmedAt);
  assert.equal(msg.delivery, undefined);
  assert.equal(repo.list().length, 1);
});

test('桌面群聊来源及主动发送各自记录，丢弃预览不写入消息库', async () => {
  const { bridge, svc, repo } = setup();
  const cap = await bridge.act({ ...target, kind: 'group', action: 'capture' }, owner);
  await assert.rejects(bridge.act({ action: 'accept', ticket: cap.ticket }, owner), /发件人/);
  const accepted = await bridge.act({ action: 'accept', ticket: cap.ticket, sender: '成员乙' }, owner);
  assert.equal(svc.get(accepted.traceId!, owner)?.sender.name, '成员乙');
  const pending = await bridge.act({ ...target, action: 'paste', text: '核对草稿' }, owner);
  await bridge.act({ action: 'discard', ticket: pending.ticket }, owner);
  await assert.rejects(bridge.act({ action: 'confirm', ticket: pending.ticket }, owner), /失效/);
  assert.equal(repo.list().length, 1);
  const out = await bridge.act({ ...target, action: 'paste', text: '第二次草稿' }, owner);
  const ok = await bridge.act({ action: 'confirm', ticket: out.ticket }, owner);
  assert.equal(svc.get(ok.traceId!, owner)?.direction, 'out');
  assert.equal(svc.get(ok.traceId!, owner)?.desktop?.source, 'confirmed');
  assert.equal(repo.list().length, 2);
});

test('只运行固定的桌面操作，拒绝非法平台、超长文本与无来源的剪贴板数据', async () => {
  let touches = 0;
  const { bridge, repo } = setup(async () => { touches++; return { ok: false, message: '窗口不匹配' }; });
  await assert.rejects(bridge.act({ action: 'capture', platform: Platform.MAIL }), /客户端/);
  await assert.rejects(bridge.act({ ...target, action: 'paste', text: 'x'.repeat(4001) }), /4000/);
  await assert.rejects(bridge.act({ ...target, action: 'capture', target: 'a\nb' }), /单行/);
  assert.equal(touches, 0);
  await assert.rejects(bridge.act({ ...target, action: 'name' }), /窗口不匹配/);
  assert.equal(repo.list().length, 0);
});
