/**
 * 跨平台转发弹窗：把当前消息推到另一个平台的目标会话。
 *
 * 后端复用 compose 的完整出站链路（限流 / 退避 / trace / 状态回流），
 * 目标必须经过用户选择；演练限于同类样例。
 */
import { useEffect, useState } from 'react';
import { App as AntApp, Form, Input, Modal, Select, AutoComplete } from 'antd';
import { isPracticeMessage, isSimulatedMessage, PRACTICE_CASE } from '@unimsg/shared';
import { useAppState } from '../../hooks/useAppState';
import { PLATFORM_META, platformMeta } from '../../utils/format';
import { Platform } from '../../types';
import type { UnifiedMessage } from '../../types';
import { store } from '../../store';

export interface ForwardModalProps {
  message: UnifiedMessage;
  open: boolean;
  onClose: () => void;
}

export function ForwardModal({ message, open, onClose }: ForwardModalProps) {
  const { message: toast } = AntApp.useApp();
  const [form] = Form.useForm<{
    platform: Platform;
    conversationId?: string;
    note?: string;
  }>();
  const [busy, setBusy] = useState(false);
  const state = useAppState();
  const platform = Form.useWatch('platform', form);
  const practice = isPracticeMessage(message);
  const choices = practice ? PRACTICE_CASE.map(x => x.platform)
    : state.health?.accountIsolation ? [Platform.DINGTALK, Platform.MAIL, Platform.FEISHU] : Object.values(Platform);
  const rows = (state.messages ?? []).filter(row => row.platform === platform && row.conversation?.id &&
    !row.desktop && !row.importedExcerpt && isSimulatedMessage(row) === isSimulatedMessage(message) &&
    isPracticeMessage(row) === practice);
  const options = [...new Map(rows.map(row => [row.conversation!.id, { value: row.conversation!.id,
    label: (row.conversation?.title || row.sender.name) + ' · ' + (row.conversation?.type === 'group' ? '群聊' : '单聊') }])).values()];

  // 默认选一个与来源不同的平台：转发到同平台没有意义
  const defaultTarget = choices.find((p) => p !== message.platform) ?? Platform.FEISHU;

  useEffect(() => {
    if (open) {
      form.setFieldsValue({ platform: defaultTarget, conversationId: '', note: '' });
    }
  }, [open, defaultTarget, form]);

  async function submit(): Promise<void> {
    let values: { platform: Platform; conversationId?: string; note?: string };
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    setBusy(true);
    try {
      const conversation = rows.find(row => row.conversation?.id === values.conversationId?.trim())?.conversation;
      const ack = await store.forward(message.traceId, {
        platform: values.platform,
        ...(values.conversationId?.trim() ? { conversationId: values.conversationId.trim() } : {}),
        ...(conversation ? { conversationTitle: conversation.title, conversationType: conversation.type } : {}),
        ...(values.note?.trim() ? { note: values.note.trim() } : {}),
      });
      toast.success(`已提交${practice ? '模拟' : ''}转发到${PLATFORM_META[values.platform].name}（traceId ${ack.message.traceId.slice(0, 8)}…）`);
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '转发失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title="转发到其他平台"
      okText="转发"
      cancelText="取消"
      confirmLoading={busy}
      onOk={() => void submit()}
      onCancel={onClose}
      destroyOnClose
    >
      <p className="forward-modal__hint">
        正文会带上「[转发自 {platformMeta(message.platform).name}]」标记，原消息不受影响。
      </p>
      <Form form={form} layout="vertical" className="forward-form" preserve={false}>
        <Form.Item
          name="platform"
          label="目标平台"
          rules={[{ required: true, message: '请选择目标平台' }]}
        >
          <Select
            onChange={() => form.setFieldValue('conversationId', undefined)}
            options={choices.map((p) => ({
              value: p,
              label: PLATFORM_META[p].name,
              disabled: p === message.platform,
            }))}
          />
        </Form.Item>
        <Form.Item
          name="conversationId"
          label="目标会话"
          rules={[{ required: true, whitespace: true, message: '请选择目标会话' }]}
          extra={practice ? '只在演练会话之间转发，内容不会发到真实平台。' : '可从已有会话选择。请核对接收对象后提交。'}
        >
          {practice ? <Select placeholder="选择模拟会话" options={options} />
            : <AutoComplete options={options} placeholder="选择会话，或填写平台 ID、邮箱地址" allowClear />}
        </Form.Item>
        <Form.Item name="note" label="附加说明（选填）">
          <Input.TextArea rows={2} maxLength={200} showCount placeholder="放在转发正文最前面的一句话" />
        </Form.Item>
      </Form>
    </Modal>
  );
}
