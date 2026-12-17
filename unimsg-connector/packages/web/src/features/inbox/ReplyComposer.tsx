import { useRef, useState } from 'react';
import { Dropdown, Input, Tag, type GetRef } from 'antd';
import { CommentOutlined, PaperClipOutlined, SendOutlined, UploadOutlined } from '@ant-design/icons';
import { MsgStatus } from '../../types';
import type { UnifiedMessage, OutboundAttachment } from '../../types';
import { FILE_LIMITS } from '../../types';
import { RippleButton } from '../../components/RippleButton';
import { usePreferences } from '../settings/preferences';
import { applyTemplateVariables, useTemplates, type ReplyTemplate } from '../settings/templates';
import { filesToAttachments, formatBytes, validateFiles } from '../../utils/attachments';
import { exampleFile } from '../visitor/exampleFile';
import { linked } from '../../services/visitor';

const { TextArea } = Input;

/** 单条回复的字符上限（与后端契约一致，计数在输入框下方展示） */
const MAX_LENGTH = 2000;

export function ReplyComposer({
  message,
  value,
  sending,
  sendDisabled = false,
  quote,
  onClearQuote,
  onChange,
  onSend,
  submitRef,
}: {
  message: UnifiedMessage;
  value: string;
  sending: boolean;
  /** 发送成功后的短暂冷却（防止手滑重复发送同一条回复） */
  sendDisabled?: boolean;
  /** 当前正在引用的消息（用户右键/长按某条消息选了「回复」才有） */
  quote?: { text: string; senderName: string };
  /** 取消引用 */
  onClearQuote?: () => void;
  onChange: (text: string) => void;
  /** 带上本次选中的附件一起回写；没有附件时传空数组 */
  onSend: (attachments: OutboundAttachment[]) => void | Promise<boolean | undefined>;
  submitRef?: React.RefObject<HTMLButtonElement>;
}) {
  const prefs = usePreferences();
  const textareaRef = useRef<GetRef<typeof TextArea>>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [attachments, setAttachments] = useState<OutboundAttachment[]>([]);
  const [fileError, setFileError] = useState('');
  const canSend = (value.trim().length > 0 || attachments.length > 0) && !sending && !sendDisabled;
  const enterToSend = prefs.sendKey === 'enter';

  /** 快捷回复模板（评审 P1-5）：{对方称呼} 按当前会话发送人替换后追加到输入框尾部 */
  const templates = useTemplates();
  const contactName = message.sender?.name ?? '';
  const insertTemplate = (tpl: ReplyTemplate): void => {
    const text = applyTemplateVariables(tpl.content, { contactName });
    const next = value.trim() ? `${value.replace(/\s+$/, '')}\n${text}` : text;
    onChange(next.slice(0, MAX_LENGTH));
  };

  // 发送按钮状态色：以「是否已有回写内容」为准，而不是追 WebSocket 推来的状态——
  // reply 是落库事实，WS 可能丢包导致状态滞后；进死信队列时保留明亮态，
  // 让用户一眼看出还能修改后重试。
  const delivered = Boolean(message.reply) && message.status !== MsgStatus.FAILED;
  const sendState = delivered ? 'sent' : 'ready';

  async function pickFiles(picked: File[]): Promise<void> {
    setFileError('');
    if (!picked.length) return;
    if (linked && (picked.length + attachments.length > 1 || picked.some(f =>
      !/\.txt$/i.test(f.name) || f.type !== 'text/plain' || f.size > 64*1024))) {
      setFileError('联机体验限一个 64 KB 以内的 UTF-8 文本，或直接点「示例文件」。');
      return;
    }
    const problem = validateFiles(picked);
    if (problem) {
      setFileError(problem);
      return;
    }
    if (attachments.length + picked.length > FILE_LIMITS.maxFiles) {
      setFileError(`最多只能带 ${FILE_LIMITS.maxFiles} 个附件`);
      return;
    }
    const total = attachments.reduce((s, a) => s + a.size, 0) + picked.reduce((s, f) => s + f.size, 0);
    if (total > FILE_LIMITS.maxTotalBytes) {
      setFileError(`附件总大小超过 ${formatBytes(FILE_LIMITS.maxTotalBytes)} 上限`);
      return;
    }
    try {
      // 选文件时就完成 base64 转换，发送动作保持同步（键盘流与单测不受异步影响）
      const converted = await filesToAttachments(picked);
      setAttachments([...attachments, ...converted]);
    } catch (e) {
      setFileError(e instanceof Error ? e.message : '读取附件失败');
    }
  }

  async function send(): Promise<void> {
    if (!canSend) return;
    const accepted = onSend(attachments);
    if (accepted && (await accepted) === false) return;
    setAttachments(current=>current===attachments?[]:current);
    setFileError('');
  }

  return (
    <section
      className="composer chat-foot"
      aria-label="回复编辑器"
      onClick={(event) => {
        const target = event.target;
        if (target === event.currentTarget
          || (target instanceof HTMLElement
            && target.matches('.composer__row, .composer__editor, .composer__bar'))) {
          textareaRef.current?.focus();
        }
      }}
    >
      <div className="composer__row">
        <div className="composer__editor">
          {quote && (
            <div className="composer__quote" data-testid="quote-chip">
              <div className="composer__quote-body">
                <span className="composer__quote-name">{quote.senderName || '对方'}</span>
                <span className="composer__quote-text">{quote.text || '（原消息为空）'}</span>
              </div>
              <button
                type="button"
                className="composer__quote-close"
                aria-label="取消引用"
                onClick={() => onClearQuote?.()}
              >
                ×
              </button>
            </div>
          )}
          <TextArea
            ref={textareaRef}
            aria-label="回复内容"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={
              enterToSend ? '输入回复内容…（Enter 发送 · Shift + Enter 换行）' : '输入回复内容…'
            }
            autoSize={{ minRows: import.meta.env.VITE_REVIEW === 'true' ? 2 : 3, maxRows: 6 }}
            maxLength={MAX_LENGTH}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !canSend) return;
              // 中文输入法确认候选词时也会触发 Enter，必须排除
              if (e.nativeEvent.isComposing) return;
              const shouldSend = enterToSend
                ? !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
                : e.ctrlKey || e.metaKey;
              if (shouldSend) {
                e.preventDefault();
                send();
              }
            }}
            onPaste={(e) => {
              // 评审 P2-12：截图/复制的文件直接进附件，不用「添加文件」绕一道；
              // 没有文件时不拦截，让文本粘贴照常走默认行为
              const files = Array.from(e.clipboardData?.files ?? []);
              if (files.length === 0) return;
              e.preventDefault();
              void pickFiles(files);
            }}
          />

          <input
            ref={fileRef}
            type="file"
            accept={linked ? '.txt' : undefined}
            multiple={!linked}
            hidden
            data-testid="reply-file-input"
            onChange={(e) => {
              void pickFiles(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
          {attachments.length > 0 && (
            <div className="composer__attachments" aria-label="待发送附件">
              {attachments.map((a, i) => (
                <Tag
                  key={`${a.name}-${i}`}
                  icon={<PaperClipOutlined />}
                  closable
                  onClose={() => setAttachments(attachments.filter((_, idx) => idx !== i))}
                >
                  {a.name} · {formatBytes(a.size)}
                </Tag>
              ))}
            </div>
          )}
          {fileError && <div className="composer__file-error" role="alert">{fileError}</div>}

          <div className="composer__bar" role="group" aria-label="回复操作">
            {import.meta.env.VITE_REVIEW === 'true' && <button type="button" className="composer__attach"
              disabled={attachments.some(f=>f.name==='答辩安排表.txt') || (linked && attachments.length>0)}
              title="随回复附上答辩教室、签到和设备的示例文本"
              onClick={()=>void pickFiles([exampleFile()])}><PaperClipOutlined/>示例文件</button>}
            {templates.length > 0 && import.meta.env.VITE_REVIEW !== 'true' && (
              <Dropdown
                trigger={['click']}
                menu={{
                  items: templates.map((t) => ({
                    key: t.id,
                    label: (
                      <span title={applyTemplateVariables(t.content, { contactName })}>
                        {t.name}
                      </span>
                    ),
                  })),
                  onClick: ({ key }) => {
                    const tpl = templates.find((x) => x.id === key);
                    if (tpl) insertTemplate(tpl);
                  },
                }}
              >
                <button
                  type="button"
                  className="composer__attach"
                  aria-label="插入快捷回复模板"
                  title="插入快捷回复模板（设置 → 模板 可管理）"
                >
                  <CommentOutlined /> 模板
                </button>
              </Dropdown>
            )}
            <button
              type="button"
              className="composer__attach"
              onClick={() => fileRef.current?.click()}
              aria-label="添加附件"
              title={linked ? '只使用不超过 64 KB 的虚构 .txt 文件，内容将传到演练服务' : `添加文件（最多 ${FILE_LIMITS.maxFiles} 个，单个 ≤ ${formatBytes(FILE_LIMITS.maxFileBytes)}）`}
            >
              <UploadOutlined /> {linked?'添加 TXT':'添加文件'}
            </button>
            <span
              className="composer__count"
              aria-live="off"
              title={`回复上限 ${MAX_LENGTH} 字（平台回写通道限制）；「新建发送」上限 4000 字`}
            >
              {value.length} / {MAX_LENGTH}
            </span>
            <RippleButton
              buttonRef={submitRef}
              loading={sending}
              disabled={!canSend}
              onClick={send}
              className={`ripple-btn--${sendState}`}
              data-testid="send-reply"
              data-send-state={sendState}
              title={delivered ? '该消息已有回写内容，可继续编辑后再次发送' : '发送回复'}
            >
              <SendOutlined />
              发送回复
            </RippleButton>
          </div>
        </div>
      </div>
    </section>
  );
}
