import { useEffect, useState } from 'react';
import { Alert, App, Button, Input, Modal, Radio, Select } from 'antd';
import { CopyOutlined, DesktopOutlined, SearchOutlined } from '@ant-design/icons';
import type { DesktopRequest, DesktopResult } from '@unimsg/shared';
import { Platform, type UnifiedMessage } from '../../types';
import { services, store } from '../../store';
import { platformMeta } from '../../utils/format';
import { PlatformGlyph } from '../../components/PlatformGlyph';
import './desktop.css';

const clients = [Platform.WECHAT, Platform.FEISHU, Platform.DINGTALK];

export function DesktopSession({ source, onClose, onSaved }: {
  source?: UnifiedMessage; onClose: () => void; onSaved: (traceId: string) => void;
}) {
  const { message } = App.useApp();
  const [platform, setPlatform] = useState(source?.platform ?? Platform.WECHAT);
  const [kind, setKind] = useState<'group' | 'p2p'>(source?.conversation?.type === 'group' ? 'group' : 'p2p');
  const [target, setTarget] = useState(source?.conversation?.title ?? '');
  const [sender, setSender] = useState('');
  const [draft, setDraft] = useState('');
  const [send, setSend] = useState(Boolean(source));
  const [pending, setPending] = useState<DesktopResult>();
  const [status, setStatus] = useState<DesktopResult>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const name = platformMeta(platform).name;
  const running = Boolean(status?.running?.includes(platform));
  const locked = !!busy || !!pending;
  const ready = running && !!target.trim();

  async function act(action: DesktopRequest['action']) {
    if (busy || !services.api.desktopAction) return;
    setError('');
    setBusy(action);
    try {
      const res = await services.api.desktopAction({
        action, platform, kind, target: target.trim(), sender: sender.trim(),
        text: action === 'paste' ? draft.trim() : undefined,
        ticket: pending?.ticket, traceId: source?.traceId,
      });
      if (action === 'status') setStatus(res);
      if (action === 'name') setTarget(res.target ?? '');
      if (action === 'capture' || action === 'paste') setPending(res);
      if (action === 'search' && res.message) message.info(res.message);
      if (action === 'discard') setPending(undefined);
      if (res.traceId) {
        message.success(send ? '已记录你的发送确认' : '所选内容已进入收件箱');
        await store.refresh().catch(() => undefined);
        onSaved(res.traceId);
      }
    } catch (reason) {
      const summary = reason instanceof Error ? reason.message : '桌面操作未完成';
      if (summary.includes('已失效')) setPending(undefined);
      setError(summary);
    } finally { setBusy(''); }
  }

  useEffect(() => { void act('status'); }, []);
  const openAssistant = ['name', 'paste', 'capture', 'search'].includes(busy);
  function close() {
    if (pending?.ticket && services.api.desktopAction) {
      void services.api.desktopAction({ action: 'discard', ticket: pending.ticket }).catch(() => undefined);
    }
    onClose();
  }

  return <Modal open title={<span><DesktopOutlined /> 桌面会话</span>} onCancel={close}
    width={596} maskClosable={false} closable={!busy} keyboard={!busy} footer={null}>
    <div className="desktop-session">
      <p className="desktop-session__intro">使用这台电脑上已登录的客户端。只处理你选中的文字，由你在客户端发送。</p>
      {!source && <Radio.Group value={send ? 'send' : 'receive'} disabled={locked}
        onChange={e => { setSend(e.target.value === 'send'); setError(''); }}
        optionType="button" buttonStyle="solid" options={[{ label: '收取消息', value: 'receive' }, { label: '主动联系', value: 'send' }]} />}
      <div className="desktop-session__clients">
        {clients.map(p => <button type="button" key={p} aria-pressed={p === platform} disabled={locked || !!source}
          onClick={() => { setPlatform(p); setTarget(''); setSender(''); setDraft(''); setError(''); }}>
          <PlatformGlyph platform={p} size={22} /><span>{platformMeta(p).name}</span>
        </button>)}
      </div>
      <div className="desktop-session__line">
        <span>{!status ? (busy ? '正在检查客户端…' : '未连接桌面助手')
          : !status.supported ? status.message
          : running ? '已检测到' + name + '进程，请确认已登录。'
          : '未检测到' + name + '，请先在本机打开客户端。'}</span>
        <Button type="link" size="small" onClick={() => void act('status')} disabled={locked}>重新检测</Button>
      </div>
      {!source && <div className="desktop-session__line">
        <Select aria-label="会话类型" value={kind} disabled={locked} onChange={v => { setKind(v); setTarget(''); setSender(''); }}
          options={[{ label: '联系人', value: 'p2p' }, { label: '群聊', value: 'group' }]} />
        <Input value={target} onChange={e => setTarget(e.target.value)} disabled={locked} aria-label="联系人或群名"
          maxLength={96} placeholder="填写名称，或从客户端选取" />
        <Button icon={<CopyOutlined />} disabled={!running || locked} onClick={() => void act('name')}>读取名称</Button>
      </div>}
      {!!source && <strong>回复{kind === 'group' ? '群聊' : '联系人'}　{target}</strong>}
      {!pending && <>
        {kind === 'group' && !send && <Input value={sender} disabled={locked} maxLength={96}
          aria-label="群消息发件人" onChange={e => setSender(e.target.value)} placeholder="填写群消息的发件人，收录前请核对" />}
        {send && <Input.TextArea value={draft} onChange={e => setDraft(e.target.value)} disabled={locked}
          autoSize={{ minRows: 3, maxRows: 7 }} placeholder="输入准备发给对方的内容" maxLength={4000} aria-label="桌面回复草稿" />}
        <div className="desktop-session__help">
          {openAssistant ? '请切换到' + name + '。在浮窗提示的位置选中文字或点击输入框，再点浮窗按钮。可在浮窗取消。'
            : send ? '① 在客户端核对会话名称，点击空白输入框。② 用浮窗粘贴草稿。③ 在客户端检查、发送后回到这里确认。'
            : '① 打开目标会话，选中一段文字。② 在浮窗中点击读取。③ 回来核对内容再保存。'}
          <small>复制与粘贴会替换系统剪贴板。桌面消息存入本机，不自动调用云端 AI。</small>
        </div>
      </>}
      {pending && <>
        <div className="desktop-session__help">
          <strong>{send ? '已执行粘贴操作，请检查原客户端' : '核对所选内容'}　·　{pending.target}</strong>
          <div className="desktop-session__preview">{pending.preview}</div>
          <small>{send ? '只有在原客户端确认发出了这段内容，再记录为本人已发送。' : '确认后会在收件箱生成一条消息，可以继续转为待办。'}</small>
        </div>
      </>}
      {error && <Alert type="warning" message={error} showIcon />}
      <div className="desktop-session__actions">
        {!pending ? <>
          <Button icon={<SearchOutlined />} disabled={!ready || locked} onClick={() => void act('search')}>粘贴名称到搜索框</Button>
          <Button type="primary" loading={openAssistant} disabled={!ready || locked || (send ? !draft.trim() : kind === 'group' && !sender.trim())}
            onClick={() => void act(send ? 'paste' : 'capture')}>{send ? '准备粘贴草稿' : '读取选中消息'}</Button>
        </> : <>
          <Button onClick={() => void act('discard')} disabled={!!busy}>放弃记录</Button>
          <Button type="primary" onClick={() => void act(send ? 'confirm' : 'accept')} loading={!!busy}>
            {send ? '本人已在客户端发送' : '确认收进收件箱'}
          </Button>
        </>}
      </div>
    </div>
  </Modal>;
}

export function DesktopReply({ source }: { source: UnifiedMessage }) {
  const [open, setOpen] = useState(false);
  return <div className="desktop-session__reply">
    <span>{source.desktop?.confirmedAt ? '本人已确认发送，未取得平台回执。' : '在本机客户端核对聊天对象后发送。'}</span>
    <Button type="primary" icon={<DesktopOutlined />} onClick={() => setOpen(true)}>在桌面客户端回复</Button>
    {open && <DesktopSession source={source} onClose={() => setOpen(false)} onSaved={() => setOpen(false)} />}
  </div>;
}
