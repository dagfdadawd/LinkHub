import { useId, useState } from 'react';
import { Alert, App as AntApp, Form, Input, Modal } from 'antd';
import dayjs from 'dayjs';
import { TODO_TITLE_MAX, type TodoDraft, type UnifiedMessage } from '../../types';
import { TodoDueInput } from './TodoDueInput';

export function TodoEditor({
  message,
  onSave,
  onClose,
}: {
  message: UnifiedMessage;
  onSave: (draft: TodoDraft) => Promise<UnifiedMessage>;
  onClose: () => void;
}) {
  const { message: toast } = AntApp.useApp();
  const fieldId = useId();
  const suggestion = message.todoSuggestion;
  // 待办初次经人工保存后，done 有明确值。此后留空的标题继续使用原消息。
  const confirmed = message.type === 'todo' && message.done !== undefined;
  const [title, setTitle] = useState(message.todoTitle ?? (confirmed ? '' : suggestion?.title ?? ''));
  const [due, setDue] = useState(() => {
    const existing = dayjs(message.dueAt);
    return message.dueAt && existing.isValid() ? existing : null;
  });
  const [saving, setSaving] = useState(false);

  async function save() {
    if (saving) return;
    setSaving(true);
    try {
      await onSave({ title: title.trim(), dueAt: due?.toISOString() });
      toast.success('待办已保存');
      onClose();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '待办保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      title={message.type === 'todo' ? '编辑待办' : '转为待办'}
      okText="保存待办"
      cancelText="取消"
      confirmLoading={saving}
      onOk={() => void save()}
      onCancel={() => { if (!saving) onClose(); }}
    >
      <Form layout="vertical" disabled={saving} onFinish={() => void save()}>
        {suggestion && (
          <Form.Item>
            <Alert
              type="info"
              message={message.intentSource === 'llm' ? '模型建议对应的原文' : '规则建议对应的原文'}
              description={
                <>
                  <div>{suggestion.evidence}</div>
                  {suggestion.deadlineText && <div>原文截止时间　{suggestion.deadlineText}</div>}
                </>
              }
            />
          </Form.Item>
        )}
        <Form.Item label="待办标题" htmlFor={`${fieldId}-title`}>
          <Input
            id={`${fieldId}-title`}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="留空时使用原消息内容"
            maxLength={TODO_TITLE_MAX}
          />
        </Form.Item>
        <Form.Item label="待办截止时间" htmlFor={`${fieldId}-due`}>
          <TodoDueInput
            id={`${fieldId}-due`}
            value={due}
            onChange={setDue}
            placeholder="选填"
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}
