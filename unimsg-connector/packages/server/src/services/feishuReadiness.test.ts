import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFeishuReadiness } from './feishuReadiness';

const base = {
  mode: 'real' as const, redirectUri: 'http://localhost:3001/api/feishu/oauth/callback?sensitive=HIDDEN',
  requested: ['im:message.send_as_user', 'im:message.p2p_msg:get_as_user', 'contact:user:search'],
  configured: true, checkApp: async () => true,
  status: { state: 'active' as const, appIdMatches: true, configured: true, accessValid: true,
    refreshValid: true, scope: 'im:message.send_as_user im:message.p2p_msg:get_as_user', reason: 'token_HIDDEN' },
  list: async () => ({ chats: [{ chatMode: 'group', name: 'HIDDEN' }], truncated: false, p2pIncluded: false }),
};
test('正式企业接入检查：令牌成功不会被当作已发布或双向验收，不回显会话', async () => {
  const r = await checkFeishuReadiness(base);
  const check = (id: string) => r.checks.find(c => c.id === id)?.status;
  assert.equal(check('app'), 'pass');
  assert.equal(check('send'), 'pass');
  assert.equal(check('contact'), 'fix');
  assert.equal(check('group'), 'fix');
  assert.equal(check('release'), 'manual');
  assert.equal(check('p2p'), 'manual');
  assert.equal(check('proof'), 'manual');
  assert.doesNotMatch(JSON.stringify(r), /HIDDEN/);
});
test('切换应用、授权过期时均不使用旧凭据读会话，模拟模式也不请求应用接口', async () => {
  let reads = 0;
  for (const state of ['invalid', 'expired', 'active'] as const) {
    const r = await checkFeishuReadiness({ ...base, status: { ...base.status, state, appIdMatches: state !== 'active' },
      list: async () => { reads++; return base.list(); } });
    assert.equal(r.checks.find(item => item.id === 'identity')?.status, 'fix');
  }
  await checkFeishuReadiness({ ...base, mode: 'mock', checkApp: async () => { reads++; return false; },
    list: async () => { reads++; return base.list(); } });
  assert.equal(reads, 0);
});
test('受限网络或无权读取：结论可操作且不泄漏远端错误正文', async () => {
  const r = await checkFeishuReadiness({ ...base, checkApp: async () => { throw Error('HIDDEN'); },
    list: async () => { throw Error('HIDDEN'); } });
  assert.equal(r.checks.find(c => c.id === 'list')?.status, 'fix');
  assert.doesNotMatch(JSON.stringify(r), /HIDDEN/);
});
