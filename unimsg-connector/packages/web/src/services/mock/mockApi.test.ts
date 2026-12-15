import { beforeEach, describe, expect, it } from 'vitest';
import { EmitterRealtime } from '../realtime';
import { MockApi } from './mockApi';
import { MsgStatus, Platform } from '../../types';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeApi() {
  const realtime = new EmitterRealtime();
  const api = new MockApi(realtime, { latency: 0, sendDelay: 5, syncDelay: 5, enrichDelay: 5 });
  return { realtime, api };
}

describe('MockApi', () => {
  let api: MockApi;
  let realtime: EmitterRealtime;

  beforeEach(() => {
    const ctx = makeApi();
    api = ctx.api;
    realtime = ctx.realtime;
  });

  it('三平台消息都能被列出，且按平台筛选正确', async () => {
    const all = await api.list();
    expect(all.length).toBeGreaterThanOrEqual(12);

    const feishu = await api.list({ platform: Platform.FEISHU });
    expect(feishu.length).toBeGreaterThan(0);
    expect(feishu.every((m) => m.platform === Platform.FEISHU)).toBe(true);

    const wechat = await api.list({ platform: Platform.WECHAT });
    expect(wechat.length).toBeGreaterThan(0);
    expect(wechat.every((m) => m.platform === Platform.WECHAT)).toBe(true);
  });

  it('关键字与「需人工确认」筛选', async () => {
    const hit = await api.list({ keyword: '周报' });
    expect(hit.length).toBeGreaterThan(0);

    const review = await api.list({ onlyReview: true });
    expect(review.length).toBeGreaterThan(0);
    expect(review.every((m) => m.needsReview)).toBe(true);
  });

  it('回复后状态 replied，异步推进到 sent → synced，并留下闭环日志', async () => {
    const [first] = await api.list();
    const ack = await api.reply(first.traceId, '收到，我会在截止前完成。');
    expect(ack.message.status).toBe(MsgStatus.REPLIED);
    expect(ack.taskId).toBe(first.traceId);

    await wait(40);
    const updated = await api.get(first.traceId);
    expect(updated?.status).toBe(MsgStatus.SYNCED);
    // Mock 回写必须如实标注投递方式：mode=mock，绝不伪装成真实平台回执
    expect(updated?.delivery?.mode).toBe('mock');
    expect(updated?.delivery?.at).toBeTruthy();

    const trace = await api.trace(first.traceId);
    const events = trace.log.map((e) => e.event);
    for (const event of ['received', 'intent', 'processing', 'replied', 'sent', 'synced']) {
      expect(events).toContain(event);
    }
    const sentEvent = trace.log.find((e) => e.event === 'sent' && e.detail?.includes('模拟发送'));
    expect(sentEvent).toBeTruthy();
  });

  it('只有附件的模拟回复保留原消息附件和已有回复', async () => {
    const target = (await api.list()).find((message) => message.reply)!;
    const attachment = { name: 'review.txt', mimeType: 'text/plain', size: 3, contentBase64: 'YWJj' };
    const read = await api.markRead(target.traceId, true);
    expect(read.updatedAt).toBe(target.updatedAt);
    const { message } = await api.reply(target.traceId, '', [attachment]);
    const metadata = { name: 'review.txt', mimeType: 'text/plain', size: 3 };

    expect(message.attachments).toEqual(target.attachments);
    expect(message.replyAttachments).toEqual([metadata]);
    expect(message.replies).toMatchObject([
      { text: target.reply, mode: 'mock', at: target.replies?.[0].at },
      { text: '', mode: 'mock', attachments: [metadata] },
    ]);
    const { message: next } = await api.reply(target.traceId, '已补充说明');
    expect(next.replyAttachments).toBeUndefined();
    expect(next.replies).toHaveLength(3);
    expect(next.replies?.[1].attachments).toEqual([metadata]);
  });

  it('主动发送是出站消息，后续回复不会把原正文复制到回复历史', async () => {
    const { message } = await api.compose({
      platform: Platform.FEISHU,
      conversationId: 'oc_mock',
      conversationType: 'p2p',
      conversationTitle: '演示联系人',
      text: '请查阅',
    });
    expect(message.direction).toBe('out');
    expect(message.conversation?.title).toBe('演示联系人');
    const { message: followUp } = await api.reply(message.traceId, '补充说明');
    expect(followUp.body).toBe('请查阅');
    expect(followUp.replies).toMatchObject([{ text: '补充说明', mode: 'mock' }]);
  });

  it('演示「发送失败」分支会进入 failed 并累计失败指标', async () => {
    // 选一条尚未成功投递过的消息：失败后不应凭空出现 delivery
    const target = (await api.list()).find((m) => m.status === MsgStatus.RECEIVED);
    expect(target).toBeTruthy();
    const sentMockBefore = (await api.health()).sentMock ?? 0;
    api.armNextSendFailure();
    await api.reply(target!.traceId, '这条会失败');
    await wait(40);
    const updated = await api.get(target!.traceId);
    expect(updated?.status).toBe(MsgStatus.FAILED);
    expect(updated?.replies?.at(-1)).toMatchObject({ failed: true, mode: 'mock' });
    // 失败不是成功投递：不写 delivery，也不累计模拟发送次数
    expect(updated?.delivery).toBeUndefined();
    const health = await api.health();
    expect(health.failed).toBeGreaterThan(0);
    expect(health.sentMock ?? 0).toBe(sentMockBefore);
  });

  it('账号状态含四类数据源与邮箱多账号，嵌套数据是深拷贝', async () => {
    const accounts = await api.accounts();
    expect(accounts.map((a) => a.platform)).toEqual([
      Platform.FEISHU,
      Platform.DINGTALK,
      Platform.WECHAT,
      Platform.MAIL,
    ]);

    const mail = accounts.find((a) => a.platform === Platform.MAIL);
    expect(mail?.configured).toBe(true);
    expect(mail?.mode).toBe('real');
    expect(mail?.accounts?.length).toBeGreaterThanOrEqual(1);
    expect(mail?.accounts?.[0]).toMatchObject({
      key: 'qq',
      address: 'me@example.com',
      imapHost: 'imap.qq.com',
      smtpHost: 'smtp.qq.com',
    });

    // 修改返回值不应污染种子数据（深拷贝）
    mail?.accounts?.[0]?.folders.push('Spam');
    const again = await api.accounts();
    expect(again.find((a) => a.platform === Platform.MAIL)?.accounts?.[0]?.folders).not.toContain('Spam');
  });

  it('演示身份的账号视图如实标「模拟」，不假装已连接本人账号', async () => {
    const accounts = await api.accounts();
    const feishu = accounts.find((a) => a.platform === Platform.FEISHU);
    const dingtalk = accounts.find((a) => a.platform === Platform.DINGTALK);

    expect(feishu?.identity?.effectiveSend).toBe('mock');
    expect(feishu?.identity?.effectiveReceive).toBe('mock');
    expect(feishu?.identity?.user.linked).toBe(false);
    expect(feishu?.identity?.user.linkMethod).toBe('oauth');
    expect(dingtalk?.identity?.effectiveSend).toBe('mock');
    expect(dingtalk?.identity?.user.linkMethod).toBe('cli');
    // 身份视图是深拷贝：改返回值不影响下一次读取
    if (feishu?.identity) feishu.identity.user.hint = '被调用方改掉';
    expect((await api.accounts())[0]?.identity?.user.hint).not.toBe('被调用方改掉');
  });

  it('演示模式不支持连接真实钉钉账号：login/logout 显式报错，status 如实返回未连接', async () => {
    await expect(api.dingtalkPersonalLogin()).rejects.toThrow(/演示模式/);
    await expect(api.dingtalkPersonalLogout()).rejects.toThrow(/演示模式/);
    const status = await api.dingtalkPersonalStatus();
    expect(status.available).toBe(false);
    expect(status.authenticated).toBe(false);
    expect(status.hint).toContain('演示模式');
  });

  it('Mock 模拟发送单独累计 sentMock', async () => {
    const before = (await api.health()).sentMock ?? 0;
    const [first] = await api.list();
    await api.reply(first.traceId, '收到');
    await wait(40);
    expect((await api.health()).sentMock).toBe(before + 1);
  });

  it('标记完成写入 done 与 done 事件', async () => {
    const todos = (await api.list({ type: 'todo' })).filter((m) => !m.done);
    const target = todos[0];
    const updated = await api.markDone(target.traceId);
    expect(updated.done).toBe(true);
    const trace = await api.trace(target.traceId);
    expect(trace.log.some((e) => e.event === 'done')).toBe(true);
  });

  it('模拟推送会发出 message.received 事件并进入列表', async () => {
    const before = (await api.list()).length;
    const events: string[] = [];
    realtime.subscribe((e) => events.push(e.type));
    const incoming = await api.simulateIncoming();
    expect(events).toContain('message.received');
    expect((await api.list()).length).toBe(before + 1);
    expect(incoming.status).toBe(MsgStatus.RECEIVED);
  });
});
describe('MockApi 授权中心（纯前端演示）', () => {
  it('onboarding 如实返回 4 个「演示模式」平台，不伪造已连接', async () => {
    const { api } = makeApi();
    const view = await api.onboarding();
    expect(view.firstRun).toBe(true);
    expect(view.dws).toMatchObject({ available: false, source: 'missing' });
    expect(view.overall).toEqual({ ready: 0, total: 4, needsAction: 0 });
    expect(view.steps.map((s) => s.id)).toEqual(['mail', 'dingtalk', 'feishu', 'wechat']);
    expect(view.steps.every((s) => s.state === 'mock')).toBe(true);
    expect(view.steps.every((s) => s.actions.length === 0)).toBe(true);
  });

  it('邮箱账号在演示模式不假成功：无账号、测试返回明确失败、保存/删除报错', async () => {
    const { api } = makeApi();
    expect(await api.mailAccounts()).toEqual([]);
    const tested = await api.mailAccountTest({
      provider: 'qq',
      address: 'me@qq.com',
      authCode: 'secret',
    });
    expect(tested.ok).toBe(false);
    expect(tested.message).toContain('演示模式');
    await expect(
      api.mailAccountCreate({ provider: 'qq', address: 'me@qq.com', authCode: 'secret' }),
    ).rejects.toThrow(/演示模式/);
    await expect(api.mailAccountDelete('local-1')).rejects.toThrow(/演示模式/);
  });
});

describe('MockApi 应用配置（演示模式）', () => {
  it('getAppConfig 返回全「未配置」视图；保存/验证不假成功', async () => {
    const { api } = makeApi();
    const view = await api.getAppConfig();
    expect(view.restartRequired).toBe(false);
    expect(view.identity.dingtalk).toBe('auto');
    expect(view.platforms.feishu.fields.appId.configured).toBe(false);
    expect(view.platforms.feishu.fields.appId.source).toBe('none');

    await expect(api.updateAppConfig({ identity: { dingtalk: 'user' } })).rejects.toThrow(/演示模式/);
    const verified = await api.mailAccountVerify('local-1');
    expect(verified.ok).toBe(false);
    expect(verified.message).toContain('演示模式');
  });

  it('reanalyze：演示模式用本地规则重算，如实标注 source=rules 且不冒充大模型', async () => {
    const { api } = makeApi();
    const all = await api.list();
    const target = all[0]!;

    const result = await api.reanalyze(target.traceId);

    expect(result.message.traceId).toBe(target.traceId);
    expect(result.message.intentSource).toBe('rules');
    expect(result.message.aiProvider).toBeUndefined();
    expect(result.message.replyDraft).toBeTruthy();
    expect(result.llm.mode).toBe('mock');
    expect(result.llm.reason).toMatch(/本地规则/);
    await expect(api.reanalyze('not-exist')).rejects.toThrow(/not found/);
  });
});
