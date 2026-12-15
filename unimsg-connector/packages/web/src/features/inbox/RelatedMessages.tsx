import { isPracticeMessage } from '@unimsg/shared';
import { useMemo, useState } from 'react';
import { Button, Input, Checkbox } from 'antd';
import { NodeIndexOutlined, DownOutlined } from '@ant-design/icons';
import type { UnifiedMessage } from '../../types';
import { platformMeta } from '../../utils/format';
import { PlatformGlyph } from '../../components/PlatformGlyph';
import { compareReferences, insertReferences, relatedMessages } from './related';
import './related.css';

export function RelatedMessages({ target, messages, draft, onUse }: {
  target: UnifiedMessage; messages: UnifiedMessage[]; draft: string; onUse: (value: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [ids, setIds] = useState<string[]>([]);
  const [open, setOpen] = useState(target.traceId === 'case-feishu' && !target.replies?.length ||
    (import.meta.env.VITE_REVIEW !== 'true' && isPracticeMessage(target) && !target.replies?.length));
  const hits = useMemo(() => relatedMessages(target, messages, query), [target, messages, query]);
  const multiple = useMemo(() => compareReferences(hits.map(row=>row.m)), [hits]);
  const selected = hits.filter(row => ids.includes(row.m.traceId));
  const value = insertReferences(draft, target.replyDraft, selected.map(row => row.m.body));
  const tooLong = value.length > 2000;
  if (!messages.some(m => m.platform !== target.platform && !m.desktop)) return null;

  return <section className="related" aria-label="跨平台核对">
    <button type="button" className="related__opener" aria-expanded={open} onClick={() => setOpen(!open)}>
      <NodeIndexOutlined aria-hidden="true" /><strong>跨平台核对</strong>
      <span>{multiple && !open ? '发现不同值，请核对' : hits.length ? hits.length + ' 条参考消息' : '在其他平台查找'}</span>
      <DownOutlined aria-hidden="true" rotate={open ? 180 : 0} />
    </button>
    {open && <div className="related__panel">
      {multiple && <p className="related__check" role="status">请核实不同记录中的{multiple}，以最新通知为准。</p>}
      <Input size="small" allowClear aria-label="查找跨平台消息" placeholder="按关键词、群名或人名查找" value={query}
        onChange={e => { setQuery(e.target.value); setIds([]); }} />
      <div className="related__matches">
        {!hits.length && <p>已加载的其他平台中没有匹配项，试试项目名称或编号。</p>}
        {hits.map(({m, common}) =>
          <label className="related__match" key={m.traceId}>
            <Checkbox checked={ids.includes(m.traceId)} aria-label={'引用' + (m.conversation?.title || m.sender.name)}
              onChange={e => setIds(e.target.checked ? [...ids, m.traceId] : ids.filter(id => id !== m.traceId))} />
            <div>
              <div className="related__source"><PlatformGlyph platform={m.platform} size={14} />
                <strong>{platformMeta(m.platform).name} · {m.conversation?.title || m.sender.name}</strong>
                <time dateTime={m.createdAt}>{new Date(m.createdAt).toLocaleString('zh-CN', {
                  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</time>
              </div>
              <p>{m.body}</p>
              {!query && common.length > 0 && <small>共同词　{common.slice(0, 3).join('、')}</small>}
            </div>
          </label>
        )}
      </div>
      <footer>
        <span>{tooLong ? '合并后超过 2000 字，请减少选择。' : '仅在本机匹配。请核对内容和分享范围。'}</span>
        <Button type="primary" size="small" disabled={!selected.length || tooLong}
          onClick={() => { onUse(value); setIds([]); setOpen(false); }}>放入草稿{selected.length ? ' (' + selected.length + ')' : ''}</Button>
      </footer>
    </div>}
  </section>;
}
