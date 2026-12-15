import { expect, it } from 'vitest';
import { Platform, MsgStatus, type UnifiedMessage } from '../../types';
import { compareReferences, insertReferences, relatedMessages } from './related';
const now = new Date().toISOString();
it('不同消息中的改期、地点调整需要人工核对，不替用户选定一个值',()=>{
  const compare=(...texts:string[])=>compareReferences(texts.map(body=>({body})));
  expect(compare('B302 13：30','B308 13:15')).toBe('时间 13:30、13:15，编号 B302、B308');
  expect(compare('B302 09:30','b302 9:30')).toBe('');
  expect(compare('B302，B308，13:15 13:30','投影仪调通。')).toBe('');
  expect(compare('abc12345 33:10','C300 22:00')).toBe('');
  expect(compare('B302，B308','B308，B302')).toBe('');
});
const main: UnifiedMessage = {
  traceId: 'one', platform: Platform.FEISHU, receivedMode: 'real', externalId: 'r1', ownerId: 'u1',
  sender: { id: 'a', name: '陈老师' }, type: 'text', body: '请核对答辩安排，教室在哪里？',
  status: MsgStatus.RECEIVED, createdAt: now, updatedAt: now,
};
const ding: UnifiedMessage = {
  ...main, traceId: 'two', platform: Platform.DINGTALK, body: '答辩安排已确认，地点在 B302。',
};
it('跨平台核对使用自然词语，隔离其他账号、桌面收录与模拟消息', () => {
  const hits = relatedMessages(main, [main, ding, { ...ding, ownerId: 'u2' }, { ...ding, direction: 'out' },
    { ...ding, desktop: { source: 'selection' } }, { ...ding, receivedMode: 'mock' }], '');
  expect(hits).toHaveLength(1);
  expect(hits[0].common).toContain('答辩');
  expect(hits[0].common).not.toContain('辩安');
  expect(relatedMessages(main, [ding], 'b302')).toHaveLength(1);
  expect(relatedMessages(main, [ding], 'B305')).toHaveLength(0);
});
it('显式演练标识匹配旧版隔离前缀，排除普通模拟和真实会话', () => {
  const practice = { ...main, practice: true, receivedMode: 'mock' as const };
  const old = { ...ding, externalId: 'lh-owner-v1:' + 'a'.repeat(64) + ':practice:local:dingtalk', receivedMode: 'mock' as const };
  const hits = relatedMessages(practice, [old, { ...ding, receivedMode: 'mock' },
    { ...old, receivedMode: 'real' }, { ...old, ownerId: 'u2' }], '');
  expect(hits.map((hit) => hit.m)).toEqual([old]);
});
it('草稿保留人工文字，自动建议可替换，重复放入同一句只保留一次', () => {
  expect(insertReferences('老师您好，', '收到。', [ding.body, ding.body])).toBe('老师您好，\n' + ding.body);
  expect(insertReferences('收到。', '收到。', [ding.body])).toBe(ding.body);
  expect(insertReferences(ding.body, '', [ding.body])).toBe(ding.body);
});
