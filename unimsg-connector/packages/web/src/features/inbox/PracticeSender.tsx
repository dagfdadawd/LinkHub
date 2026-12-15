import { useState } from 'react';
import { App, Button, Input, Modal, Select } from 'antd';
import { useNavigate } from 'react-router-dom';
import { PRACTICE_CASE } from '@unimsg/shared';
import { services, store } from '../../store';

export function PracticeSender() {
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [index, setIndex] = useState(1);
  const [text, setText] = useState('答辩安排有变化，签到时间提前到 13:15，请核对。');
  const navigate = useNavigate();
  const { message } = App.useApp();
  async function deliver() {
    if (sending || !services.api.practice) return;
    setSending(true);
    try {
      const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join('');
      const result = await services.api.practice({ platform: PRACTICE_CASE[index].platform, text: text.trim(), requestId });
      setOpen(false);
      store.resetFilters();
      await store.refresh();
      navigate('/inbox/' + encodeURIComponent(result.traceId));
      message.success('模拟来信已进入评审服务器。');
    } catch (e) { message.error(e instanceof Error ? e.message : '添加失败，请稍后重试'); }
    finally { setSending(false); }
  }
  return <>
    <Button onClick={() => setOpen(true)}>模拟来信</Button>
    <Modal open={open} onCancel={() => setOpen(false)} onOk={() => void deliver()}
      title="向评审服务器添加模拟消息" okText="放进收件箱" cancelText="取消" confirmLoading={sending}
      okButtonProps={{disabled: !text.trim()}}>
      <p>同一评审账号的其他浏览器也会收到更新。请只填写测试内容。</p>
      <Select aria-label="来信来源" style={{width:'100%',marginBlock:12}} value={index} onChange={setIndex}
        options={PRACTICE_CASE.map((entry,i) => ({value:i,label:entry.label + ' · ' + entry.title}))}/>
      <Input.TextArea rows={4} maxLength={500} aria-label="模拟来信内容" value={text} onChange={e => setText(e.target.value)}/>
    </Modal>
  </>;
}
