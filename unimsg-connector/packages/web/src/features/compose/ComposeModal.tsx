/**
 * 「新建发送」：赛题 A 功能需求 3 的统一入口主动发送界面。
 *
 * 与「回复」的区别：不依赖先收到某条消息，可直接选平台 + 填目标会话 +
 * 输入文本 + 挂附件。后端把这次发送纳入同一条闭环状态机（含 traceId），
 * 因此发送后在收件箱与「全链路回放」里都能逐步看到状态回流。
 *
 * 另外支持勾选「同时加为待办」：手填标题 / 截止时间，待办就是这条发出的
 * 消息本身（不再造一条额外消息），发送完成即出现在「待办」清单里可持续跟进。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Dayjs } from 'dayjs';
import { isSimulatedMessage } from '@unimsg/shared';
import { Alert, App as AntApp, Button, Checkbox, Input, Modal, Radio, Select, Space, Tag } from 'antd';
import { CheckSquareOutlined, PaperClipOutlined, SearchOutlined, SendOutlined, UploadOutlined } from '@ant-design/icons';
import { FILE_LIMITS, Platform, TODO_TITLE_MAX } from '../../types';
import type { ComposeRequest, IdentityRole, SendCapabilities } from '../../types';
import type { AccountInfo, ContactDirectory, MailAccountInfo } from '../../services/api';
import { PLATFORM_META, formatRelative, platformMeta } from '../../utils/format';
import { buildConversations } from '../../utils/conversations';
import { UserOutlined } from '@ant-design/icons';
import { useAppState } from '../../hooks/useAppState';
import { IdentityTag } from '../../components/IdentityTag';
import { filesToAttachments, formatBytes, validateFiles } from '../../utils/attachments';
import { formatSendError } from '../../utils/sendError';
import { services, store } from '../../store';
import { TodoDueInput } from '../todos/TodoDueInput';

const { TextArea } = Input;

const PLATFORM_OPTIONS = Object.values(Platform).map((p) => ({
  value: p,
  label: PLATFORM_META[p].name,
}));

/** 统一入口自己发的消息用的假发信人，不能当成联系人名 */
const LINKHUB_SENDER = 'LinkHub 统一入口';

/**
 * 新建发送的正文上限（B6 评审）：出站正文上限 4000 字符，与后端出站校验一致
 * （packages/server/src/services/outbound.ts 的 normalizeCompose：「文本消息最长 4000 字符」）。
 * 为什么与回复框的 2000 不同：回复是针对一条已收到消息的回写（ReplyComposer 的契约是
 * MAX_LENGTH=2000），语境明确、通常一两句话；新建发送是统一入口的主动外呼，不依赖
 * 已有消息语境，后端给出发送通道更宽的 4000 上限。前端在输入时同步计数拦截，
 * 避免用户点「发送」后才被后端以 400 打回。
 */
const COMPOSE_TEXT_MAX = 4000;

/**
 * 平台原始 ID 长这样：`ou_c8bb…` / `oc_abc…` / `cidvtwl…==` / `cli_…`。
 * 判断依据是「够长 + 纯 ASCII + 没有中文和空格」，人起的名字（Jarvis / 测试群）不会命中。
 */
export function looksLikePlatformId(name: string | undefined): boolean {
  const v = (name ?? '').trim();
  if (v.length < 12) return false;
  if (/[一-龥\s]/.test(v)) return false;
  return /^[A-Za-z0-9_+/=-]+$/.test(v);
}

/**
 * 「发给谁」的展示名：优先人话，实在没有名字就用「单聊 · …尾部6位」，
 * 完整 ID 放到 tooltip 里——列表里铺一长串 ID 用户根本认不出是谁。
 */
export function pickTargetLabel(
  name: string | undefined,
  conversationId: string,
  type?: 'p2p' | 'group',
): string {
  const v = (name ?? '').trim();
  if (v && !looksLikePlatformId(v) && v !== '（未命名会话）') return v;
  const kind = type === 'group' ? '群聊' : '单聊';
  const tail = conversationId ? conversationId.slice(-6) : '';
  return tail ? `${kind} · …${tail}` : `未命名${kind}`;
}

export function ComposeModal({
  open,
  onClose,
  onSent,
}: {
  open: boolean;
  onClose: () => void;
  onSent?: (taskId: string) => void;
}) {
  const { message: toast } = AntApp.useApp();
  const state = useAppState();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [platform, setPlatform] = useState<Platform>(Platform.FEISHU);
  /** 选中的会话（内部存会话键，对用户只展示名字）；邮箱平台用下面的地址输入框 */
  const [targetKey, setTargetKey] = useState<string | null>();
  const [conversationId, setConversationId] = useState('');
  const [recipientType, setRecipientType] = useState<'p2p' | 'group'>('p2p');
  const [accounts, setAccounts] = useState<AccountInfo[]>([]);
  const [mailAccount, setMailAccount] = useState<string>();
  /** 本次发送身份：仅飞书/钉钉且后端身份视图可用时可指定；默认跟随后端 effectiveSend */
  const [sendIdentity, setSendIdentity] = useState<IdentityRole>();
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  /** 同时手动加一条待办：勾选后这条发出的消息本身进入待办清单（同一条记录，不另造消息） */
  const [todoEnabled, setTodoEnabled] = useState(false);
  const [todoTitle, setTodoTitle] = useState('');
  const [todoDue, setTodoDue] = useState<Dayjs>();
  const [caps, setCaps] = useState<SendCapabilities[]>([]);
  const [sending, setSending] = useState(false);
  /** 平台会话名录与按姓名查询的人员 */
  const [directory, setDirectory] = useState<ContactDirectory>();
  const [contactInput, setContactInput] = useState('');
  const [composingContact, setComposingContact] = useState(false);
  const [contactSearch, setContactSearch] = useState<{ query: string }>();
  const [contactResult, setContactResult] = useState<ContactDirectory>();

  // 拉一次该平台的会话名录（只读、后端有缓存）；旧后端没有该接口时保持 undefined
  useEffect(() => {
    if (!open || platform === Platform.MAIL) return;
    let alive = true;
    services.api
      .contacts(platform)
      .then((result) => {
        if (alive) setDirectory(result);
      })
      .catch(() => {
        if (alive) setDirectory(undefined);
      });
    return () => {
      alive = false;
    };
  }, [open, platform]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    services.api.capabilities()
      .then((list) => { if (alive) setCaps(list); })
      .catch(() => { /* 能力接口不可用时按全平台可发文本处理，不阻断演示 */ });
    services.api.accounts()
      .then((list) => {
        if (!alive) return;
        setAccounts(list);
      })
      .catch(() => { /* 账号接口不可用时退回服务端默认身份/账号，不阻断发送 */ });
    return () => { alive = false; };
  }, [open]);

  const mailAccounts: MailAccountInfo[] =
    accounts.find((a) => a.platform === Platform.MAIL)?.accounts ?? [];
  const identity = accounts.find((a) => a.platform === platform)?.identity;
  const userAvailable = Boolean(identity?.user.linked);
  const botAvailable = Boolean(identity?.botAvailable);
  const bothIdentitiesAvailable = Boolean(identity && userAvailable && botAvailable);
  const effectiveSend = identity?.effectiveSend;

  // 打开 / 切平台时默认跟随后端 effectiveSend（本人或机器人）；Mock 不给可选身份
  useEffect(() => {
    if (!open) return;
    setSendIdentity(
      effectiveSend === 'user' || effectiveSend === 'bot' ? effectiveSend : undefined,
    );
  }, [open, platform, effectiveSend, userAvailable, botAvailable]);

  // 选邮箱平台时默认第一个已配置账号；已选项被移除时同步纠正
  useEffect(() => {
    if (!open || platform !== Platform.MAIL || mailAccounts.length === 0) return;
    setMailAccount((prev) =>
      prev && mailAccounts.some((a) => a.key === prev) ? prev : mailAccounts[0].key,
    );
  }, [open, platform, mailAccounts]);

  const cap = caps.find((c) => c.platform === platform);
  const accountMode = accounts.find((a) => a.platform === platform)?.mode;
  // 仅本人登录时，机器人通道可能仍是 mock。优先使用当前账号的实际发送身份。
  const mockChannel = effectiveSend ? effectiveSend === 'mock' : (cap?.mode ?? accountMode) === 'mock';
  const isolated = state.health?.accountIsolation === true;
  const linkedForSend = !isolated || (platform === Platform.DINGTALK && userAvailable)
    || (platform === Platform.MAIL && mailAccounts.length > 0);
  useEffect(() => {
    if (isolated && platform !== Platform.DINGTALK && platform !== Platform.MAIL) setPlatform(Platform.DINGTALK);
  }, [isolated, platform]);
  const requiresWechatConfirmation = platform === Platform.WECHAT && !mockChannel;
  const isGroup = recipientType === 'group';
  const allowContactSearch = !isGroup && !mockChannel && (platform === Platform.FEISHU || platform === Platform.DINGTALK);
  const contactQuery = allowContactSearch ? contactInput.trim() : '';
  const platformDirectory = directory?.platform === platform ? directory : undefined;

  useEffect(() => {
    if (!open || !contactQuery || composingContact) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      services.api.contacts(platform, contactQuery)
        .then((result) => { if (alive) setContactResult(result); })
        .catch(() => {
          if (alive) setContactResult({ platform, available: false, items: [], reason: '查询通讯录失败，请稍后重试。' });
        });
    }, contactSearch?.query === contactQuery ? 0 : 350);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, platform, contactQuery, contactSearch, composingContact]);

  const targetOptions = useMemo(() => {
    const searched = contactQuery && contactResult?.platform === platform ? contactResult.items : [];
    const dirById = new Map(platformDirectory?.items.map((it) => [it.id, it]));
    for (const item of searched) dirById.set(item.id, item);

    const fromMessages = buildConversations(state.messages)
      .filter((c) => c.platform === platform && !c.messages.some(m => m.desktop || m.importedExcerpt ||
        (!mockChannel && (isSimulatedMessage(m) || m.delivery?.mode === 'mock' ||
          m.conversation?.id.startsWith('practice:') || m.conversation?.id.startsWith('mock:')))))
      .map((c) => {
        const withConv = c.messages.find((m) => m.conversation?.id);
        const conversationId = withConv?.conversation?.id ?? '';
        const directoryItem = dirById.get(conversationId);
        const conversationType = directoryItem?.type ?? withConv?.conversation?.type ?? c.conversationType ?? 'p2p';
        const readableSender = conversationType === 'p2p' ? c.messages
          .map((m) => m.sender?.name)
          .find((n): n is string => Boolean(n && !looksLikePlatformId(n) && n !== LINKHUB_SENDER)) : undefined;
        const name = [directoryItem?.name, c.title === '群聊' ? undefined : c.title, readableSender]
          .find((n): n is string => Boolean(n && !looksLikePlatformId(n)));
        return {
          value: c.key,
          label: pickTargetLabel(name, conversationId, conversationType),
          // 悬停能看到原始值（排查时仍然有用），但列表/输入框只显示人话
          rawTitle: [c.title, conversationId].filter(Boolean).join(' · '),
          conversationId,
          conversationType,
          dingtalkRecipient: directoryItem?.dingtalkRecipient
            ?? withConv?.conversation?.dingtalkRecipient,
          lastAt: c.lastAt as string | undefined,
          group: conversationType === 'group',
          fromDirectory: false,
        };
      })
      .filter((o) => o.conversationId);

    const known = new Set(fromMessages.map((o) => o.conversationId));
    const extra = [...dirById.values()]
      .filter((it) => it.id && !known.has(it.id))
      .map((it) => ({
        value: `${platform}:${it.id}`,
        label: pickTargetLabel(it.name, it.id, it.type),
        rawTitle: [it.name, it.id].filter(Boolean).join(' · '),
        conversationId: it.id,
        conversationType: it.type,
        dingtalkRecipient: it.dingtalkRecipient,
        lastAt: undefined as string | undefined,
        group: it.type === 'group',
        fromDirectory: true,
      }))
      .sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'));

    const options = [...fromMessages, ...extra].filter((item) => item.conversationType === recipientType);
    if (!contactQuery) return options;
    if (!contactResult) return [];
    const matches = new Set(searched.map((item) => item.id));
    const keyword = contactQuery.toLowerCase();
    return options.filter((item) => matches.has(item.conversationId) || item.label.toLowerCase().includes(keyword));
  }, [state.messages, platform, platformDirectory, contactResult, contactQuery, recipientType, mockChannel]);

  const selectedTarget = targetOptions.find((o) => o.value === targetKey);

  // 默认选中该平台最近的个人会话；切换类型或搜索后由用户重新选择
  useEffect(() => {
    if (!open || platform === Platform.MAIL || isGroup || contactQuery) return;
    setTargetKey((prev) => {
      if (prev !== undefined) return prev;
      // 微信手动填了目标时，不被「自动选第一个会话」覆盖
      if (platform === Platform.WECHAT && conversationId.trim()) return prev;
      return targetOptions[0]?.value;
    });
  }, [open, platform, targetOptions, conversationId, contactQuery, isGroup]);

  // 邮箱：目标是收件地址，仍用输入框；预填该平台最近一条会话（历史上用过的地址）
  useEffect(() => {
    if (!open || platform !== Platform.MAIL) return;
    const recent = store.getSnapshot().messages.find(
      (m) => m.platform === platform && m.conversation?.id,
    );
    setConversationId(recent?.conversation?.id ?? '');
  }, [platform, open]);

  const manualWechatTarget = platform === Platform.WECHAT ? conversationId.trim() : '';
  // 显式指定模拟目标，避免服务端复用不同类型的最近会话。
  const useDemoTarget = !isolated && platform !== Platform.MAIL && mockChannel && !isGroup
    && targetKey === undefined && targetOptions.length === 0 && !manualWechatTarget;
  const resolvedConversationId = platform === Platform.MAIL
    ? conversationId.trim()
    : manualWechatTarget || selectedTarget?.conversationId || (useDemoTarget ? 'mock:demo' : '');
  const recipientLabel = platform === Platform.MAIL
    ? resolvedConversationId
    : manualWechatTarget || selectedTarget?.label || (useDemoTarget ? '演示会话' : '');
  const selectedRecipient = isGroup ? undefined : selectedTarget?.dingtalkRecipient;
  const needsDingtalkPersonal = selectedRecipient?.type === 'openDingTalkId' && !mockChannel;
  const hasTarget = (Boolean(resolvedConversationId) || (platform === Platform.MAIL && mockChannel))
    && (!needsDingtalkPersonal || userAvailable);
  const canSend = !sending
    && linkedForSend
    && hasTarget
    && (text.trim().length > 0 || files.length > 0)
    && (files.length === 0 || cap?.file !== false);

  function pickFiles(picked: File[]): void {
    const next = [...files, ...picked].slice(0, FILE_LIMITS.maxFiles);
    const problem = validateFiles(next);
    if (problem) {
      toast.error(problem);
      return;
    }
    setFiles(next);
  }

  function clearContactSearch(): void {
    setContactInput('');
    setComposingContact(false);
    setContactSearch(undefined);
    setContactResult(undefined);
  }

  function renderTargetOption(item: (typeof targetOptions)[number]) {
    return (
      <span className="compose-target__option" title={item.rawTitle}>
        <span className={`compose-target__avatar${item.group ? ' is-group' : ''}`} aria-hidden="true">
          {item.group ? '群' : <UserOutlined />}
        </span>
        <span className="compose-target__name">{item.label}</span>
        <span className="compose-target__meta">
          {item.group ? '群聊' : '单聊'}
          {item.lastAt ? ` · ${formatRelative(item.lastAt)}` : ''}
          {item.fromDirectory ? ' · 通讯录' : ''}
        </span>
      </span>
    );
  }

  async function handleSend(): Promise<void> {
    if (!canSend) return;
    setSending(true);
    try {
      const attachments = await filesToAttachments(files);
      const req: ComposeRequest = {
        platform,
        ...(resolvedConversationId ? { conversationId: resolvedConversationId } : {}),
        conversationType: platform === Platform.MAIL ? 'p2p' : recipientType,
        ...(selectedRecipient ? { dingtalkRecipient: selectedRecipient } : {}),
        // 会话名一起带上：不带的话这条发送会在收件箱里形成一个没有名字的会话
        ...(platform !== Platform.MAIL && recipientLabel
          ? { conversationTitle: recipientLabel }
          : {}),
        ...(platform === Platform.MAIL && mailAccount ? { mailAccount } : {}),
        // 身份显式下发：两种身份都可用时尊重用户选择；只有一种时等同 effectiveSend。
        // Mock 通道不传（服务端整体模拟，不接受身份覆盖）。
        ...(needsDingtalkPersonal ? { identity: 'user' } : sendIdentity ? { identity: sendIdentity } : {}),
        text: text.trim(),
        ...(attachments.length > 0 ? { attachments } : {}),
        // 勾选「同时加为待办」才带 todo：传 {} 也代表建待办（标题回退消息内容）
        ...(todoEnabled
          ? {
              todo: {
                ...(todoTitle.trim() ? { title: todoTitle.trim() } : {}),
                ...(todoDue ? { dueAt: todoDue.toISOString() } : {}),
              },
            }
          : {}),
      };
      const taskId = await store.compose(req);
      if (requiresWechatConfirmation) {
        toast.info('正在微信里搜索收件人。请在确认窗口核对聊天后点击「确认并发送」。');
      }
      setText('');
      setFiles([]);
      setTodoEnabled(false);
      setTodoTitle('');
      setTodoDue(undefined);
      onSent?.(taskId);
      onClose();
    } catch (e) {
      const rawMessage = e instanceof Error ? e.message : '发送失败';
      // 真实模式缺目标会话：给可执行的下一步，而不是只报 conversationId
      if (!mockChannel && /conversationId|目标会话|缺少会话/.test(rawMessage)) {
        toast.error('真实发送需要目标会话：请从收件箱打开一条该平台消息点「回复」，或填写会话 ID 后重试。');
      } else {
        // 后端建议「改用 identity=user」在本人身份未连接时做不到：按能力替换成去连接的指引（NEW-P2-3）
        toast.error(formatSendError(rawMessage, identity));
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <Modal
      open={open}
      onCancel={onClose}
      afterClose={() => {
        if (targetKey === null || contactQuery) setTargetKey(undefined);
        clearContactSearch();
      }}
      title="新建发送 · 向指定平台发送消息或文件"
      destroyOnHidden
      width={560}
      /* 整体上移：默认 top=100 在小屏上会把「发送给 / 发送」挤到折叠线以下 */
      style={{ top: 24 }}
      /* 内容区自己滚，footer 的「发送」永远可见，不用一路翻到底 */
      styles={{ body: { maxHeight: 'min(62vh, 640px)', overflowY: 'auto', paddingRight: 6 } }}
      footer={
        <div className="compose-footer">
          <span className="compose-footer__recipient" role="status">
            {!linkedForSend ? '请先到「连接账号」授权此平台' : recipientLabel ? <>收件人 <strong>{recipientLabel}</strong></> : '请选择收件人'}
          </span>
          <Space>
            <Button onClick={onClose}>取消</Button>
            <Button
              type="primary"
              icon={requiresWechatConfirmation ? <SearchOutlined aria-hidden="true" /> : <SendOutlined aria-hidden="true" />}
              disabled={!canSend}
              loading={sending}
              onClick={() => void handleSend()}
              data-testid="compose-send"
            >
              {requiresWechatConfirmation ? '搜索收件人' : '发送'}
            </Button>
          </Space>
        </div>
      }
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <div>
          <div className="compose-field__label">目标平台</div>
          <Select
            value={platform}
            options={state.health?.accountIsolation
              ? PLATFORM_OPTIONS.filter(({ value }) => value === Platform.DINGTALK || value === Platform.MAIL)
              : PLATFORM_OPTIONS}
            onChange={(v) => {
              setPlatform(v as Platform);
              setConversationId('');
              setTargetKey(undefined);
              setRecipientType('p2p');
              clearContactSearch();
            }}
            style={{ width: '100%' }}
            aria-label="目标平台"
          />
        </div>

        {platform === Platform.MAIL && (
          <div>
            <div className="compose-field__label">发件邮箱</div>
            <Select
              value={mailAccount}
              options={mailAccounts.map((a) => ({
                value: a.key,
                label: `${a.label}（${a.address}）`,
              }))}
              onChange={setMailAccount}
              disabled={mailAccounts.length === 0}
              placeholder={mailAccounts.length === 0 ? '未配置邮箱账号' : undefined}
              style={{ width: '100%' }}
              aria-label="发件邮箱"
              data-testid="compose-mail-account"
            />
            {mailAccounts.length === 0 && (
              <div className="compose-field__hint">
                暂无可用邮箱账号：请先到「连接账号」页添加邮箱账号（需要邮箱授权码）。
              </div>
            )}
          </div>
        )}

        <div>
          {platform === Platform.MAIL ? (
            <>
              <div className="compose-field__label">收件邮箱地址</div>
              <Input
                value={conversationId}
                onChange={(e) => setConversationId(e.target.value)}
                placeholder="收件邮箱地址"
                aria-label="目标会话"
              />
              <div className="compose-field__hint">
                留空会复用该平台最近一封邮件往来的地址；首次给新地址发信时直接填写即可。
              </div>
            </>
          ) : (
            <>
              <div className="compose-field__label">发送给</div>
              <Radio.Group
                aria-label="收件人类型"
                value={recipientType}
                optionType="button"
                buttonStyle="solid"
                onChange={(e) => {
                  setRecipientType(e.target.value);
                  setTargetKey(null);
                  setConversationId('');
                  clearContactSearch();
                }}
                options={[
                  { value: 'p2p', label: '个人' },
                  { value: 'group', label: '群聊' },
                ]}
                style={{ marginBottom: 8 }}
              />
              {allowContactSearch && (
                <Input.Search
                  value={contactInput}
                  onChange={(e) => {
                    const value = e.target.value;
                    setContactInput(value);
                    if (value.trim() === contactQuery) return;
                    setTargetKey(null);
                    setContactSearch(undefined);
                    setContactResult(undefined);
                  }}
                  onCompositionStart={() => setComposingContact(true)}
                  onCompositionEnd={() => setComposingContact(false)}
                  onSearch={(value) => {
                    const query = value.trim();
                    if (!query || composingContact) return;
                    setTargetKey(null);
                    setContactResult(undefined);
                    setContactSearch({ query });
                  }}
                  maxLength={50}
                  allowClear
                  enterButton="查通讯录"
                  aria-label="通讯录关键词"
                  placeholder="输入联系人姓名"
                />
              )}
              {contactQuery ? (
                <>
                  <div className="compose-field__hint" role="status">
                    {contactResult?.reason
                      || (!contactResult ? '正在查询通讯录…' : targetOptions.length
                        ? `找到 ${targetOptions.length} 个结果${selectedTarget ? '。' : '，请点击选择收件人。'}`
                        : '未找到符合条件的联系人。')}
                    {targetOptions.length > 0 && contactResult?.source && ` · ${contactResult.source}`}
                  </div>
                  {targetOptions.length > 0 && (
                    <div className="compose-contact-results" role="group" aria-label="联系人搜索结果">
                      {targetOptions.map((item) => (
                        <Button
                          key={item.value}
                          block
                          className="compose-contact-result"
                          aria-pressed={item.value === selectedTarget?.value}
                          onClick={() => setTargetKey(item.value)}
                        >
                          {renderTargetOption(item)}
                        </Button>
                      ))}
                    </div>
                  )}
                </>
              ) : (platform !== Platform.WECHAT || targetOptions.length > 0) && (
                <>
                  <Select
                    className="compose-target"
                    showSearch
                    value={selectedTarget?.value ?? null}
                    options={targetOptions}
                    onChange={(value) => {
                      setTargetKey(value);
                      if (platform === Platform.WECHAT) setConversationId('');
                    }}
                    optionFilterProp="label"
                    placeholder={targetOptions.length === 0
                      ? (isGroup ? '暂无可选群聊' : '暂无可选联系人')
                      : (isGroup ? '选择群聊' : '选择联系人')}
                    disabled={targetOptions.length === 0}
                    style={{ width: '100%' }}
                    aria-label="发送给"
                    data-testid="compose-target"
                    optionRender={(option) => renderTargetOption(option.data)}
                  />
                  {platform !== Platform.WECHAT && (
                    <div className="compose-field__hint">
                      {targetOptions.length === 0
                        ? platformDirectory?.reason
                          || `该平台还没有可发送的${isGroup ? '群聊' : '个人会话'}。收到${isGroup ? '群' : '个人'}消息后，相应会话会出现在这里。`
                        : platformDirectory?.reason || '可从收件箱会话和平台名录中选择。'}
                    </div>
                  )}
                </>
              )}
              {platform === Platform.WECHAT && (
                <div className="compose-wechat-target" data-testid="compose-wechat-target">
                  <label className="compose-field__label" htmlFor="compose-wechat-name">
                    {targetOptions.length > 0 ? '或填写' : '填写'}{isGroup ? '微信群名' : '微信好友备注名'}
                  </label>
                  <Input
                    id="compose-wechat-name"
                    value={conversationId}
                    onChange={(e) => {
                      setConversationId(e.target.value);
                      setTargetKey(null);
                    }}
                    placeholder={isGroup ? '例如：项目群' : '例如：张三'}
                    aria-label="微信目标会话"
                  />
                  {requiresWechatConfirmation && (
                    <div className="compose-field__hint">
                      搜索会打开微信。核对聊天名称并点击「确认并发送」后，LinkHub 才会粘贴正文或附件。
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* 发送身份：只在后端下发了身份视图（飞书 / 钉钉）时出现；两种身份都可用才可切换 */}
        {identity && (
          <div className="compose-identity" data-testid="compose-identity">
            <div className="compose-field__label">发送身份</div>
            {needsDingtalkPersonal ? (
              <div className="compose-field__hint">
                {userAvailable ? '这位联系人通过钉钉本人账号发送。' : '请先连接钉钉本人账号，再向这位联系人发送。'}
              </div>
            ) : bothIdentitiesAvailable ? (
              <>
                <Radio.Group
                  value={sendIdentity}
                  onChange={(e) => setSendIdentity(e.target.value as IdentityRole)}
                  aria-label="发送身份"
                >
                  <Radio value="user">
                    本人
                    {identity.user.displayName ? `（${identity.user.displayName}）` : ''}
                  </Radio>
                  <Radio value="bot">机器人</Radio>
                </Radio.Group>
                <div className="compose-field__hint">
                  默认跟随后端策略（当前是{effectiveSend === 'user' ? '本人' : '机器人'}）。
                  以本人发送时，收件人看到的是你；以机器人发送时，收件人看到的是机器人。
                </div>
              </>
            ) : effectiveSend === 'mock' ? (
              <>
                <IdentityTag role="mock" action="send" />
                <div className="compose-field__hint">
                  当前平台是演示模式：只会生成本地模拟发送记录，不会真的发到平台，因此不能选择本人 / 机器人身份。
                </div>
              </>
            ) : (
              <>
                <IdentityTag role={effectiveSend === 'user' ? 'user' : 'bot'} action="send" />
                <div className="compose-field__hint">
                  {effectiveSend === 'user'
                    ? `当前只能以本人身份发送${identity.user.displayName ? `（${identity.user.displayName}）` : ''}：机器人通道不可用。${identity.botHint}`
                    : `当前只能以机器人身份发送：本人账号未连接。${identity.user.hint}`}
                </div>
              </>
            )}
          </div>
        )}

        <div>
          <div className="compose-field__label">文本内容（也可只发文件）</div>
          <TextArea
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="输入要发送的文本…"
            autoSize={{ minRows: 3, maxRows: 6 }}
            maxLength={COMPOSE_TEXT_MAX}
            aria-label="发送文本"
          />
          {/*
            实时字数（B6 评审）：不用 antd 的 showCount，改用与回复框同款的
            composer__count（右对齐小字 + 等宽数字），两个入口的计数观感一致；
            左侧小字说明 4000 与回复框 2000 的差异来源，来源依据见 COMPOSE_TEXT_MAX 注释。
          */}
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <span className="compose-field__hint" style={{ marginTop: 0 }}>
              主动发送为出站正文，上限 {COMPOSE_TEXT_MAX} 字（回复框为 2000）
            </span>
            <span className="composer__count" aria-live="off" data-testid="compose-count">
              {text.length} / {COMPOSE_TEXT_MAX}
            </span>
          </div>
        </div>

        <div>
          <div className="compose-field__label">
            附件（最多 {FILE_LIMITS.maxFiles} 个 · 单文件 ≤ {formatBytes(FILE_LIMITS.maxFileBytes)}）
          </div>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              pickFiles(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
            data-testid="compose-file-input"
          />
          <Button icon={<UploadOutlined />} onClick={() => fileRef.current?.click()}>
            添加文件
          </Button>
          {files.length > 0 && (
            <div style={{ marginTop: 8 }}>
              {files.map((f, i) => (
                <Tag
                  key={`${f.name}-${i}`}
                  icon={<PaperClipOutlined />}
                  closable
                  onClose={() => setFiles(files.filter((_, idx) => idx !== i))}
                  style={{ marginBottom: 4 }}
                >
                  {f.name} · {formatBytes(f.size)}
                </Tag>
              ))}
            </div>
          )}
        </div>

        {/* 手动加待办：待办就是这条发出的消息本身（同一条记录），发送完成即进入待办清单 */}
        <div className="compose-todo">
          <Checkbox
            checked={todoEnabled}
            onChange={(e) => setTodoEnabled(e.target.checked)}
            data-testid="compose-todo-toggle"
          >
            <CheckSquareOutlined aria-hidden="true" /> 同时加为待办
          </Checkbox>
          <div className="compose-field__hint">
            勾选后这条发出的消息会同时出现在「待办」清单里，可随时勾选完成；标题与截止时间都可以不填。
          </div>
          {todoEnabled && (
            <div className="compose-todo__fields">
              <div>
                <div className="compose-field__label">待办标题（选填）</div>
                <Input
                  value={todoTitle}
                  onChange={(e) => setTodoTitle(e.target.value)}
                  placeholder="默认用消息内容作为标题"
                  maxLength={TODO_TITLE_MAX}
                  showCount
                  aria-label="待办标题"
                  data-testid="compose-todo-title"
                />
              </div>
              <div>
                <div className="compose-field__label">截止时间（选填）</div>
                <TodoDueInput
                  value={todoDue ?? null}
                  onChange={(value) => setTodoDue(value ?? undefined)}
                  placeholder="不设置则不显示截止提醒"
                  label="待办截止时间"
                />
              </div>
            </div>
          )}
        </div>

        {cap && (
          <Alert
            type={mockChannel ? 'info' : 'success'}
            showIcon
            message={`当前 ${platformMeta(platform).name} 通道：${mockChannel ? '演示模式（模拟发送，不会真的调用平台）' :
              effectiveSend === 'user' && !userAvailable ? '本人身份需先授权' : '真实平台接口'}`}
            description={cap.note ?? '文本与文件都按统一消息格式转换后发送，状态会回流到全链路回放'}
          />
        )}
      </Space>
    </Modal>
  );
}
