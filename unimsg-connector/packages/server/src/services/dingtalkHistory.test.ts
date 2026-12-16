import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform, MsgStatus } from '@unimsg/shared';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { LlmService } from './llm';
import { OcrService } from './ocr';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';
import {
  DingtalkHistoryError,
  dingtalkHistoryBackfillHours,
  formatDwsTime,
  importDingtalkHistory,
  mapDingtalkHistoryMessage,
  parseDwsCreateTime,
} from './dingtalkHistory';

function makeSvc() {
  const repo = new InMemoryRepository();
  const svc = new MessageService(
    repo, connectors, new LlmService({ mode: 'mock' }), new OcrService(), new RateLimiter(3, 5), () => {},
  );
  return { repo, svc };
}

const NOW = Date.parse('2026-12-16T15:00:00+08:00');

test('parseDwsCreateTime：无时区按北京时间解析；带时区按自身时区', () => {
  assert.equal(parseDwsCreateTime('2026-12-15 16:28:23'), Date.parse('2026-12-15T16:28:23+08:00'));
  assert.equal(parseDwsCreateTime('2026-12-15T16:28:23+08:00'), Date.parse('2026-12-15T16:28:23+08:00'));
  assert.equal(parseDwsCreateTime('2026-12-15T08:28:23Z'), Date.parse('2026-12-15T08:28:23Z'));
  assert.equal(parseDwsCreateTime('bad', 1234), 1234);
});

test('formatDwsTime：输出带 +08:00 的北京时间', () => {
  assert.equal(formatDwsTime(Date.parse('2026-12-15T08:28:23Z')), '2026-12-15T16:28:23+08:00');
});

test('mapDingtalkHistoryMessage：外部 ID/原始时间/类型映射 + 跳过自己', () => {
  const conv = { conversationId: 'cid-team', name: '项目群', type: 'group' };
  const base = {
    messageId: 'msgA', senderId: 'u-other', sender: '张三', createTime: '2026-12-15 16:28:23',
    messageType: 'text', text: '明天开会',
  };
  const msg = mapDingtalkHistoryMessage(base, conv, { selfOpenDingtalkId: 'u-self', now: NOW })!;
  assert.equal(msg.platform, Platform.DINGTALK);
  assert.equal(msg.externalId, 'dingtalk:msgA');
  assert.equal(msg.sender.id, 'u-other');
  assert.equal(msg.sender.name, '张三');
  assert.deepEqual(msg.conversation, { id: 'cid-team', type: 'group', title: '项目群' });
  assert.equal(msg.body, '明天开会');
  assert.equal(msg.type, 'text');
  assert.equal(msg.createdAt, '2026-12-15T08:28:23.000Z');
  assert.equal(msg.receivedAs, 'user');
  assert.equal(msg.direction, 'in');
  assert.equal(msg.status, MsgStatus.RECEIVED);
  assert.equal(msg.importedHistory, true);

  // 自己发的消息跳过；图片/卡片给占位文本；无 messageId 或空正文返回 null
  assert.equal(mapDingtalkHistoryMessage({ ...base, senderId: 'u-self' }, conv, { selfOpenDingtalkId: 'u-self' }), null);
  const img = mapDingtalkHistoryMessage({ ...base, messageId: 'm2', messageType: 'picture', text: '' }, conv)!;
  assert.equal(img.type, 'image');
  assert.equal(img.body, '[图片]');
  const card = mapDingtalkHistoryMessage({ ...base, messageId: 'm3', messageType: 'interactiveCard', text: '' }, conv)!;
  assert.equal(card.type, 'text');
  assert.equal(card.body, '[卡片消息]');
  const direct = mapDingtalkHistoryMessage({ ...base, messageId: 'm4' }, { conversationId: 'cid-p2p', type: 'direct' })!;
  assert.equal(direct.conversation?.type, 'p2p');
  assert.equal(mapDingtalkHistoryMessage({ ...base, messageId: '' }, conv), null);
  assert.equal(mapDingtalkHistoryMessage({ ...base, messageId: 'm5', text: '   ' }, conv), null);
});

test('DINGTALK_HISTORY_BACKFILL_HOURS：读取/截断/非法值', () => {
  const old = process.env.DINGTALK_HISTORY_BACKFILL_HOURS;
  try {
    process.env.DINGTALK_HISTORY_BACKFILL_HOURS = '168';
    assert.equal(dingtalkHistoryBackfillHours(), 168);
    process.env.DINGTALK_HISTORY_BACKFILL_HOURS = '9999';
    assert.equal(dingtalkHistoryBackfillHours(), 720);
    process.env.DINGTALK_HISTORY_BACKFILL_HOURS = 'abc';
    assert.equal(dingtalkHistoryBackfillHours(), 0);
    process.env.DINGTALK_HISTORY_BACKFILL_HOURS = '0';
    assert.equal(dingtalkHistoryBackfillHours(), 0);
  } finally {
    if (old === undefined) delete process.env.DINGTALK_HISTORY_BACKFILL_HOURS;
    else process.env.DINGTALK_HISTORY_BACKFILL_HOURS = old;
  }
});

function fakeDws(records: string[][]) {
  return async (args: string[]) => {
    records.push(args);
    if (args[1] === '+recent-conversations') {
      return { code: 0, stdout: JSON.stringify({ ok: true, outcome: 'success', data: {
        complete: true,
        conversations: [
          { conversationId: 'cid-team', name: '项目群', type: 'group', latestMessageTime: '2026-12-16T14:00:00+08:00' },
          { conversationId: 'cid-p2p', name: '李四', type: 'direct' },
        ],
      } }), stderr: '' };
    }
    if (args[1] === '+chat-messages') {
      const conv = args[args.indexOf('--conversation-id') + 1];
      const messages = conv === 'cid-team'
        ? [
          { conversationId: 'cid-team', messageId: 'm1', senderId: 'u-other', sender: '张三', messageType: 'text',
            createTime: '2026-12-15 09:00:00', text: '历史消息一' },
          { conversationId: 'cid-team', messageId: 'm2', senderId: 'u-self', sender: '我', messageType: 'text',
            createTime: '2026-12-15 09:05:00', text: '自己发的不导入' },
          { conversationId: 'cid-team', messageId: 'm3', senderId: 'u-other2', sender: '王五', messageType: 'richText',
            createTime: '2026-12-16 10:00:00', text: '历史消息二' },
        ]
        : [
          { conversationId: 'cid-p2p', messageId: 'm4', senderId: 'u-li', sender: '李四', messageType: 'text',
            createTime: '2026-12-16 11:00:00', text: '单聊历史' },
        ];
      return { code: 0, stdout: JSON.stringify({ complete: true, count: messages.length, messages }), stderr: '' };
    }
    return { code: 2, stdout: '', stderr: 'unexpected args' };
  };
}

test('importDingtalkHistory：遍历会话、跳过自己、幂等去重、按北京时间窗口查询', async () => {
  const { repo, svc } = makeSvc();
  const calls: string[][] = [];
  const summary = await importDingtalkHistory(svc, {
    hours: 168, now: NOW, run: fakeDws(calls), selfOpenDingtalkId: 'u-self', log: () => {},
  });
  assert.equal(summary.conversations, 2);
  assert.equal(summary.fetchedMessages, 4);
  assert.equal(summary.added, 3);
  assert.equal(summary.duplicates, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.failedConversations, 0);

  const stored = repo.list({ platform: Platform.DINGTALK });
  assert.equal(stored.length, 3);
  const m1 = stored.find((m) => m.externalId === 'dingtalk:m1')!;
  assert.equal(m1.body, '历史消息一');
  assert.equal(m1.createdAt, '2026-12-15T01:00:00.000Z');
  assert.equal(m1.importedHistory, true);
  assert.equal(m1.conversation?.title, '项目群');
  assert.equal(stored.some((m) => m.externalId === 'dingtalk:m2'), false, '自己发的消息不导入');
  const p2p = stored.find((m) => m.externalId === 'dingtalk:m4')!;
  assert.equal(p2p.conversation?.type, 'p2p');
  assert.equal(p2p.conversation?.title, '李四');

  // 查询窗口：168 小时、北京时间；带 --order asc / --page-all 且按会话分别拉
  const recent = calls.find((a) => a[1] === '+recent-conversations')!;
  assert.equal(recent[recent.indexOf('--start') + 1], '2026-12-09T15:00:00+08:00');
  assert.equal(recent[recent.indexOf('--end') + 1], '2026-12-16T15:00:00+08:00');
  assert.equal(calls.filter((a) => a[1] === '+chat-messages').length, 2);

  // 再跑一次：全部重复，不新增
  const again = await importDingtalkHistory(svc, {
    hours: 168, now: NOW, run: fakeDws([]), selfOpenDingtalkId: 'u-self', log: () => {},
  });
  assert.equal(again.added, 0);
  assert.equal(again.duplicates, 3);
  assert.equal(repo.list({ platform: Platform.DINGTALK }).length, 3);
});

test('importDingtalkHistory：dws 失败给出中文错误，不写任何消息', async () => {
  const { repo, svc } = makeSvc();
  await assert.rejects(
    () => importDingtalkHistory(svc, {
      hours: 24, now: NOW, selfOpenDingtalkId: 'u-self', log: () => {},
      run: async () => ({ code: 5, stdout: '', stderr: 'not logged in' }),
    }),
    (e: unknown) => e instanceof DingtalkHistoryError && /读取钉钉会话列表失败/.test(e.message),
  );
  assert.equal(repo.list().length, 0);
});

test('importDingtalkHistory：非法时间范围报错', async () => {
  const { svc } = makeSvc();
  await assert.rejects(
    () => importDingtalkHistory(svc, { startMs: 2000, endMs: 1000, run: fakeDws([]), log: () => {} }),
    /结束时间必须晚于开始时间/,
  );
});
