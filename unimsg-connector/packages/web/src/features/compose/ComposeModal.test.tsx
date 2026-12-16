import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import dayjs from 'dayjs';
import type { PlatformIdentityView, UserIdentityStatus } from '@unimsg/shared';
import type { ContactDirectory } from '../../services/api';
import { Platform } from '../../types';

/**
 * 目标选择器的候选人来自「收件箱会话」，这里用固定消息代替真实 store，
 * 保证测试不依赖本机后端，也能覆盖「单聊 / 群聊」两种目标。
 */
const hoisted = vi.hoisted(() => {
  const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const fixtures = [
    {
      traceId: 't-p2p',
      platform: 'feishu',
      externalId: 'e-p2p',
      sender: { id: 'u1', name: '张三' },
      conversation: { id: 'oc_demo_1', type: 'p2p' },
      type: 'text',
      body: '你好',
      status: 'received',
      createdAt: iso(5),
      updatedAt: iso(5),
    },
    {
      traceId: 't-group',
      platform: 'feishu',
      externalId: 'e-group',
      sender: { id: 'u2', name: '王五' },
      conversation: { id: 'oc_group_1', type: 'group', title: '项目群' },
      type: 'text',
      body: '收到',
      status: 'received',
      createdAt: iso(1),
      updatedAt: iso(1),
    },
  ];
  const messages: unknown[] = [...fixtures];
  return { fixtures, messages };
});

vi.mock('../../hooks/useAppState', () => ({
  useAppState: () => ({ messages: hoisted.messages }),
}));

import { ComposeModal } from './ComposeModal';
import { services, store } from '../../store';

function setup() {
  const compose = vi.spyOn(store, 'compose').mockResolvedValue('trace-compose-1');
  const onClose = vi.fn();
  render(
    <AntApp>
      <ComposeModal open onClose={onClose} />
    </AntApp>,
  );
  return { compose, onClose };
}

/** 模拟后端 /api/accounts 下发的飞书身份视图（两种身份可用 / 仅一种 / Mock） */
function feishuIdentity(
  patch: Partial<PlatformIdentityView> = {},
  userPatch: Partial<UserIdentityStatus> = {},
): PlatformIdentityView {
  return {
    policy: 'auto',
    effectiveSend: 'user',
    effectiveReceive: 'user',
    user: {
      state: 'linked',
      linked: true,
      displayName: '陈晓',
      hint: '本人身份已连接',
      canLink: true,
      linkMethod: 'oauth',
      ...userPatch,
    },
    botAvailable: true,
    botHint: '机器人凭据齐全',
    receiveHint: '本人身份：飞书用户轮询（20s）',
    sendHint: '本人身份：user_access_token 发送',
    ...patch,
  };
}

function mockFeishuIdentity(identity: PlatformIdentityView) {
  vi.spyOn(services.api, 'accounts').mockResolvedValue([
    {
      platform: Platform.FEISHU,
      label: '飞书',
      configured: true,
      policy: 'auto',
      mode: 'real',
      canReceive: true,
      canSend: true,
      identity,
    },
  ]);
}

/** 从「发送给」下拉里选一个联系人或群（对用户只看到名字，看不到会话 ID） */
async function pickTarget(name: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '发送给' }));
  // 选项在虚拟列表里，按 title 定位；已选中的会话也会显示同名文字，不能用 getByText
  const option = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(`.ant-select-item-option[title="${name}"]`);
    if (!el) throw new Error(`没有找到选项：${name}`);
    return el;
  });
  fireEvent.click(option);
}

async function fillAndSend(targetName = '张三', text = '请查收周报') {
  await pickTarget(targetName);
  fireEvent.change(screen.getByLabelText('发送文本'), { target: { value: text } });
  fireEvent.click(screen.getByTestId('compose-send'));
}

/**
 * 在「截止时间」里输入并回车提交。
 * 走输入框而不是点日历格子：不依赖「本月有哪几天」，测试不会随运行日期变化。
 */
async function setTodoDue(value: string) {
  const input = document.querySelector<HTMLInputElement>('.compose-todo__fields .ant-picker-input input');
  if (!input) throw new Error('没有找到截止时间输入框');
  fireEvent.mouseDown(input);
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
  await waitFor(() => expect(input.value).toBe(value));
}

beforeEach(() => {
  hoisted.messages.splice(0, hoisted.messages.length, ...hoisted.fixtures);
});

afterEach(() => vi.restoreAllMocks());

describe('ComposeModal（统一入口主动发送）', () => {
  it('钉钉只登录本人时，机器人没有凭据也能搜索通讯录并选个人发送', async () => {
    const platform=Platform.DINGTALK;
    vi.spyOn(services.api,'accounts').mockResolvedValue([{platform,label:'钉钉',mode:'mock',
      configured:false,policy:'auto',canSend:false,canReceive:false,
      identity:feishuIdentity({policy:'user',botAvailable:false})}]);
    vi.spyOn(services.api,'capabilities').mockResolvedValue([{platform,mode:'mock',text:true,
      file:true,maxFiles:5,maxFileBytes:1024}]);
    vi.spyOn(services.api,'contacts').mockImplementation(async (p,q)=>({platform:p,available:true,
      items:q==='周宁'?[{id:'fake-open-zhou',name:'周宁（演练）',type:'p2p',
        dingtalkRecipient:{type:'openDingTalkId',id:'fake-open-zhou'}}]:[]}));
    const {compose}=setup();
    fireEvent.mouseDown(screen.getByRole('combobox',{name:'目标平台'}));
    const opt=await waitFor(()=>{
      const el=document.querySelector<HTMLElement>('.ant-select-item-option[title="钉钉"]');
      if (!el) throw new Error('缺少钉钉选项');
      return el;
    });
    fireEvent.click(opt);
    fireEvent.change(await screen.findByLabelText('通讯录关键词'),{target:{value:'周宁'}});
    fireEvent.click(screen.getByRole('button',{name:'查通讯录'}));
    fireEvent.click(await screen.findByRole('button',{name:/周宁（演练）/}));
    fireEvent.change(screen.getByLabelText('发送文本'),{target:{value:'请核实场地'}});
    expect(screen.queryByText(/演示模式：只是模拟发送/)).toBeNull();
    fireEvent.click(screen.getByTestId('compose-send'));
    await waitFor(()=>expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({platform,identity:'user',conversationId:'fake-open-zhou',
      dingtalkRecipient:{type:'openDingTalkId',id:'fake-open-zhou'}});
  });
  it('可选平台/会话，提交文本并走 store.compose', async () => {
    const { compose } = setup();
    expect(screen.getByText('新建发送 · 向指定平台发送消息或文件')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '个人' })).toBeChecked();

    await pickTarget('张三');
    fireEvent.change(screen.getByLabelText('发送文本'), { target: { value: '请查收周报' } });
    // 选中会话 + 有正文 = 可发送（点击后按钮进入 loading，所以断言要在点击前）
    expect(screen.getByTestId('compose-send')).toBeEnabled();
    fireEvent.click(screen.getByTestId('compose-send'));

    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({
      platform: Platform.FEISHU,
      conversationId: 'oc_demo_1',
      conversationType: 'p2p',
      text: '请查收周报',
    });
  });

  it('切换到群聊会清空个人收件人，只能选择群聊并按群聊发送', async () => {
    const { compose } = setup();
    await pickTarget('张三');
    fireEvent.change(screen.getByLabelText('发送文本'), { target: { value: '请查收周报' } });
    expect(screen.getByTestId('compose-send')).toBeEnabled();

    fireEvent.click(screen.getByRole('radio', { name: '群聊' }));
    expect(document.querySelector('.compose-footer__recipient')?.textContent).toBe('');
    expect(screen.getByText('选择群聊')).toBeInTheDocument();
    expect(screen.getByLabelText('发送文本')).toHaveValue('请查收周报');
    expect(screen.getByTestId('compose-send')).toBeDisabled();
    expect(screen.queryByLabelText('通讯录关键词')).toBeNull();

    await pickTarget('项目群');
    expect(document.querySelector('.ant-select-item-option[title="张三"]')).toBeNull();
    fireEvent.click(screen.getByTestId('compose-send'));

    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({
      conversationId: 'oc_group_1',
      conversationType: 'group',
    });
  });

  it('群聊下拉可选择平台名录中的群，个人下拉不显示这些群', async () => {
    vi.spyOn(services.api, 'contacts').mockResolvedValue({
      platform: Platform.FEISHU,
      available: true,
      items: [{ id: 'oc_directory_group', name: '平台群', type: 'group' }],
    });
    const { compose } = setup();
    await pickTarget('张三');
    expect(document.querySelector('.ant-select-item-option[title="项目群"]')).toBeNull();
    expect(document.querySelector('.ant-select-item-option[title="平台群"]')).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: '群聊' }));
    await fillAndSend('平台群');
    await waitFor(() => expect(compose).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'oc_directory_group',
      conversationTitle: '平台群',
      conversationType: 'group',
    })));
  });

  it('输入姓名后直接显示联系人，选中才启用发送并提交对应 ID', async () => {
    mockFeishuIdentity(feishuIdentity());
    vi.spyOn(services.api, 'capabilities').mockResolvedValue([]);
    const contacts = vi.spyOn(services.api, 'contacts').mockImplementation(async (platform, query) => ({
      platform,
      available: true,
      source: '飞书通讯录',
      items: query ? [{ id: 'ou_new_colleague', name: '新同事', type: 'p2p' }] : [],
    }));
    const { compose } = setup();
    fireEvent.change(screen.getByLabelText('发送文本'), { target: { value: '你好' } });
    fireEvent.change(screen.getByLabelText('通讯录关键词'), { target: { value: '新同事' } });
    expect(screen.getByText('正在查询通讯录…')).toBeInTheDocument();
    expect(screen.getByTestId('compose-send')).toBeDisabled();

    const result = await screen.findByRole('button', { name: /新同事/ });
    await waitFor(() => expect(result).toBeVisible());
    expect(result).toHaveAttribute('aria-pressed', 'false');
    expect(contacts).toHaveBeenCalledWith(Platform.FEISHU, '新同事');
    expect(screen.getByTestId('compose-send')).toBeDisabled();
    fireEvent.click(result);
    expect(result).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('收件人', { exact: true })).toHaveTextContent('收件人 新同事');
    expect(screen.getByTestId('compose-send')).toBeEnabled();

    fireEvent.click(screen.getByTestId('compose-send'));
    await waitFor(() => expect(compose).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'ou_new_colleague',
      conversationType: 'p2p',
      conversationTitle: '新同事',
      text: '你好',
    })));
  });

  it('改关键词并清空时要求重新选收件人，也忽略上一次的晚到结果', async () => {
    mockFeishuIdentity(feishuIdentity());
    vi.spyOn(services.api, 'capabilities').mockResolvedValue([]);
    let resolveOldSearch!: (directory: ContactDirectory) => void;
    const oldSearch = new Promise<ContactDirectory>((resolve) => { resolveOldSearch = resolve; });
    const contacts = vi.spyOn(services.api, 'contacts').mockImplementation(async (platform, query) => {
      if (query === '小陈') return oldSearch;
      return { platform, available: true, items: [] };
    });
    const { compose } = setup();
    await pickTarget('张三');
    fireEvent.change(screen.getByLabelText('发送文本'), { target: { value: '你好' } });
    expect(screen.getByTestId('compose-send')).toBeEnabled();

    const input = screen.getByLabelText('通讯录关键词');
    fireEvent.change(input, { target: { value: '小陈' } });
    fireEvent.click(screen.getByRole('button', { name: '查通讯录' }));
    await waitFor(() => expect(contacts).toHaveBeenCalledWith(Platform.FEISHU, '小陈'));
    fireEvent.change(input, { target: { value: '没有这个人' } });
    fireEvent.click(screen.getByRole('button', { name: '查通讯录' }));
    expect(await screen.findByText('未找到符合条件的联系人。')).toBeVisible();

    await act(async () => {
      resolveOldSearch({
        platform: Platform.FEISHU,
        available: true,
        items: [{ id: 'ou_chen', name: '小陈', type: 'p2p' }],
      });
    });
    expect(screen.queryByRole('button', { name: /小陈/ })).not.toBeInTheDocument();
    expect(screen.getByText('未找到符合条件的联系人。')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '' } });
    expect(document.querySelector('.compose-footer__recipient')?.textContent).toBe('');
    expect(screen.getByTestId('compose-send')).toBeDisabled();
    expect(compose).not.toHaveBeenCalled();
  });

  it('通讯录查询失败时显示原因，仍可以选择同名的已有会话', async () => {
    mockFeishuIdentity(feishuIdentity());
    vi.spyOn(services.api, 'capabilities').mockResolvedValue([]);
    vi.spyOn(services.api, 'contacts').mockImplementation(async (platform, query) => ({
      platform,
      available: !query,
      items: [],
      reason: query ? '请重新授权飞书通讯录。' : undefined,
    }));
    const { compose } = setup();
    fireEvent.change(screen.getByLabelText('通讯录关键词'), { target: { value: '张三' } });
    fireEvent.click(screen.getByRole('button', { name: '查通讯录' }));
    expect(await screen.findByText('请重新授权飞书通讯录。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /张三/ }));
    fireEvent.change(screen.getByLabelText('发送文本'), { target: { value: '你好' } });
    fireEvent.click(screen.getByTestId('compose-send'));
    await waitFor(() => expect(compose).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'oc_demo_1',
      conversationTitle: '张三',
    })));
  });

  it('该平台没有会话：选择器禁用并提示先收到消息，发送按钮不可用', () => {
    hoisted.messages.splice(0, hoisted.messages.length);
    setup();

    expect(screen.getByText(/还没有可发送的个人，收到消息后会出现在这里/)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '发送给' })).toBeDisabled();
    expect(screen.getByTestId('compose-send')).toBeDisabled();
  });

  it.each([
    { type: 'p2p', label: '个人', recipient: '张三', placeholder: '例如：张三' },
    { type: 'group', label: '群聊', recipient: '项目群', placeholder: '例如：项目群' },
  ])('微信可手动选择$label并输入目标发送', async ({ type, label, recipient, placeholder }) => {
    // 本例验证真实桌面桥的二次确认。模拟通道不会操作微信，按钮应为「发送」。
    vi.spyOn(services.api, 'capabilities').mockResolvedValue([]);
    vi.spyOn(services.api, 'accounts').mockResolvedValue([]);
    const { compose } = setup();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '目标平台' }));
    fireEvent.click(await screen.findByTitle('微信'));

    expect(screen.queryByRole('combobox', { name: '发送给' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: label }));
    expect(screen.getByRole('button', { name: '搜索收件人' })).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value: recipient } });
    fireEvent.change(screen.getByLabelText('发送文本'), { target: { value: '微信手动目标测试' } });
    expect(screen.getByTestId('compose-send')).toBeEnabled();
    fireEvent.click(screen.getByTestId('compose-send'));

    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({
      platform: Platform.WECHAT,
      conversationId: recipient,
      conversationType: type,
      conversationTitle: recipient,
      text: '微信手动目标测试',
    });
  });

  it('文本与附件都为空时禁止发送', () => {
    setup();
    expect(screen.getByTestId('compose-send')).toBeDisabled();
  });

  it('B6：正文实时计数 x / 4000，计数旁说明与回复框 2000 的差异来源', () => {
    setup();
    fireEvent.change(screen.getByLabelText('发送文本'), { target: { value: '请查收周报' } });
    // 与回复框 composer__count 同款交互：实时显示「已输入 / 上限」
    expect(screen.getByTestId('compose-count')).toHaveTextContent('5 / 4000');
    // 上限差异可解释：主动发送是出站正文（4000），回复是单条消息回写（2000）
    expect(screen.getByText(/主动发送为出站正文，上限 4000 字（回复框为 2000）/)).toBeInTheDocument();
  });

  it('选邮箱平台时可切换发件邮箱，并随请求提交所选账号', async () => {
    // 测试环境可能指向真实后端；账号列表打桩，避免依赖本机服务
    vi.spyOn(services.api, 'accounts').mockResolvedValue([{
      platform: Platform.MAIL,
      configured: true,
      accounts: [
        { key: 'qq', label: 'QQ邮箱', address: 'me@qq.com', imapHost: 'imap.qq.com', smtpHost: 'smtp.qq.com', folders: ['INBOX'] },
        { key: '163', label: '163邮箱', address: 'team@163.com', imapHost: 'imap.163.com', smtpHost: 'smtp.163.com', folders: ['INBOX'] },
      ],
    }]);
    const { compose } = setup();

    fireEvent.mouseDown(screen.getByRole('combobox', { name: '目标平台' }));
    fireEvent.click(await screen.findByTitle('邮箱'));
    expect(screen.queryByRole('radio', { name: '群聊' })).toBeNull();

    const mailSelect = await screen.findByRole('combobox', { name: '发件邮箱' });
    // 默认选中第一个已配置账号
    await screen.findByText('QQ邮箱（me@qq.com）');

    fireEvent.mouseDown(mailSelect);
    fireEvent.click(await screen.findByTitle('163邮箱（team@163.com）'));

    fireEvent.change(screen.getByLabelText('目标会话'), { target: { value: 'to@example.com' } });
    fireEvent.change(screen.getByLabelText('发送文本'), { target: { value: '请查收发件账号测试' } });
    fireEvent.click(screen.getByTestId('compose-send'));

    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({
      platform: Platform.MAIL,
      conversationId: 'to@example.com',
      mailAccount: '163',
      text: '请查收发件账号测试',
    });
  });
});

describe('ComposeModal 发送身份（本人 / 机器人）', () => {
  it('两种身份都可用：出现单选并默认跟随后端 effectiveSend（本人），提交 identity=user', async () => {
    mockFeishuIdentity(feishuIdentity());
    const { compose } = setup();

    const userRadio = await screen.findByRole('radio', { name: /本人/ });
    expect(userRadio).toBeChecked();
    expect(screen.getByRole('radio', { name: '机器人' })).not.toBeChecked();
    expect(screen.getByText(/当前默认用本人身份发送，可切换/)).toBeInTheDocument();

    await fillAndSend();
    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({
      platform: Platform.FEISHU,
      identity: 'user',
    });
  });

  it('两种身份都可用：可手动改选机器人，提交 identity=bot', async () => {
    mockFeishuIdentity(feishuIdentity());
    const { compose } = setup();

    expect(await screen.findByRole('radio', { name: /本人/ })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: '机器人' }));

    await fillAndSend();
    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({ identity: 'bot' });
  });

  it('只有机器人可用：不给单选，提示未连接本人账号、只能用机器人身份发送并提交 bot', async () => {
    mockFeishuIdentity(
      feishuIdentity(
        { effectiveSend: 'bot', effectiveReceive: 'bot' },
        { state: 'not_linked', linked: false, displayName: undefined, hint: '本人账号未连接，点击账号页连接。' },
      ),
    );
    const { compose } = setup();

    expect(await screen.findByText('机器人发送')).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /本人|机器人/ })).toBeNull();
    expect(screen.getByText(/你还没连接本人账号，暂时只能用机器人身份发送/)).toBeInTheDocument();

    await fillAndSend();
    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({ identity: 'bot' });
  });

  it('只有本人可用：不给单选，说明会用本人账号发送并提交 user', async () => {
    mockFeishuIdentity(
      feishuIdentity({ botAvailable: false, botHint: '机器人凭据缺失' }),
    );
    const { compose } = setup();

    expect(await screen.findByText('本人发送')).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /本人|机器人/ })).toBeNull();
    expect(screen.getByText(/会用你自己的账号（陈晓）发出去/)).toBeInTheDocument();

    await fillAndSend();
    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).toMatchObject({ identity: 'user' });
  });

  it('平台整体 Mock：标「模拟发送」，不能选身份，提交时不带 identity', async () => {
    mockFeishuIdentity(
      feishuIdentity(
        { effectiveSend: 'mock', effectiveReceive: 'mock' },
        { state: 'unavailable', linked: false, canLink: false },
      ),
    );
    const { compose } = setup();

    expect(await screen.findByText('模拟发送')).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /本人|机器人/ })).toBeNull();
    expect(screen.getByText(/演示模式：不会真的发出去/)).toBeInTheDocument();

    await fillAndSend();
    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).not.toHaveProperty('identity');
  });

  it('NEW-P2-3：本人未连接时，后端「改用 identity=user」建议被替换成去连接的指引', async () => {
    mockFeishuIdentity(
      feishuIdentity(
        { effectiveSend: 'bot', effectiveReceive: 'bot' },
        { state: 'not_linked', linked: false, hint: '本人账号未连接。' },
      ),
    );
    const { compose } = setup();
    compose.mockRejectedValueOnce(
      new Error(
        '飞书机器人当前不可用：缺少 FEISHU_APP_ID / FEISHU_APP_SECRET。请补齐凭据后重试，或改用 identity=user 以本人身份发送',
      ),
    );

    // 等身份块渲染后再发送，确保 identity 已下发（catch 分支据此判断 linked）
    await screen.findByText('机器人发送');
    await fillAndSend();

    expect(
      await screen.findByText(/本人身份未连接，连接后可用本人身份发送/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/改用 identity=user/)).toBeNull();
    // 原始可执行的部分（补齐凭据）保留
    expect(screen.getByText(/请补齐凭据后重试/)).toBeInTheDocument();
  });

  it('NEW-P2-3：本人已连接时保留后端原建议（此时建议可执行）', async () => {
    mockFeishuIdentity(feishuIdentity({ effectiveSend: 'bot', effectiveReceive: 'user' }));
    const { compose } = setup();
    compose.mockRejectedValueOnce(
      new Error('请补齐机器人凭据后重试，或改用 identity=user 以本人身份发送'),
    );

    await screen.findByRole('radio', { name: '机器人' });
    await fillAndSend();

    expect(await screen.findByText(/本人身份发送/)).toBeInTheDocument();
    expect(screen.queryByText(/本人身份未连接，连接后可用本人身份发送/)).toBeNull();
  });
});

describe('ComposeModal 同时加为待办（手动添加）', () => {
  it('默认不勾选：不渲染待办字段，请求里也不带 todo', async () => {
    const { compose } = setup();

    expect(screen.queryByTestId('compose-todo-toggle')).toBeInTheDocument();
    expect(screen.queryByTestId('compose-todo-title')).toBeNull();
    expect(document.querySelector('.compose-todo__fields')).toBeNull();

    await fillAndSend();
    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0]).not.toHaveProperty('todo');
  });

  it('勾选后手填标题与截止时间，随同一次 compose 下发（不额外发「加入待办」请求）', async () => {
    const { compose } = setup();

    fireEvent.click(screen.getByTestId('compose-todo-toggle'));
    fireEvent.change(await screen.findByLabelText('待办标题'), { target: { value: '跟进周报' } });
    await setTodoDue('2026-11-20 18:00');

    await fillAndSend();
    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));

    const req = compose.mock.calls[0][0];
    expect(req.todo).toEqual({
      title: '跟进周报',
      dueAt: dayjs('2026-11-20 18:00').toISOString(),
    });
  });

  it('只勾选、不填标题和截止：todo 传空对象，后端回退用消息内容做标题', async () => {
    const { compose } = setup();

    fireEvent.click(screen.getByTestId('compose-todo-toggle'));
    await fillAndSend();

    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));
    expect(compose.mock.calls[0][0].todo).toEqual({});
  });

  it('发送成功后清空待办选项（下一次发送默认是普通消息）', async () => {
    const { compose } = setup();

    fireEvent.click(screen.getByTestId('compose-todo-toggle'));
    fireEvent.change(await screen.findByLabelText('待办标题'), { target: { value: '跟进周报' } });
    await fillAndSend();
    await waitFor(() => expect(compose).toHaveBeenCalledTimes(1));

    // 弹窗关闭前组件状态已重置：重新渲染打开时不应带着上一条的待办设置
    expect(screen.queryByTestId('compose-todo-title')).toBeNull();
  });
});


