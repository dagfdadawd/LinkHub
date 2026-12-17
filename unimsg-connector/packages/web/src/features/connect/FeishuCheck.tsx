import { useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Button, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import type { FeishuReadiness } from '@unimsg/shared';
import type { ContactDirectory } from '../../services/api';

export function FeishuCheck({ check, loadGroups, renderActions }: {
  check: () => Promise<FeishuReadiness>;
  loadGroups: () => Promise<ContactDirectory>;
  renderActions: (checkButton: ReactNode) => ReactNode;
}) {
  const [result, setResult] = useState<FeishuReadiness>();
  const [groups, setGroups] = useState<ContactDirectory>();
  const [running, setRunning] = useState<'check' | 'groups'>();
  const [error, setError] = useState('');
  const [keyword, setKeyword] = useState('');
  async function run(action: 'check' | 'groups') {
    setError('');
    setRunning(action);
    setGroups(undefined);
    try {
      if (action === 'check') { setResult(undefined); setResult(await check()); }
      else setGroups(await loadGroups());
    } catch {
      setError(action === 'check' ? '飞书连接检查未完成，请确认 LinkHub 服务与网络正常后重试。' : '暂时无法读取群列表，请稍后重试。');
    } finally { setRunning(undefined); }
  }
  const visibleGroups = groups?.items.filter(entry => entry.type === 'group' && entry.name.includes(keyword.trim())) ?? [];
  return <>
      {renderActions(
        <Button size="small" icon={<ReloadOutlined aria-hidden="true" />} disabled={!!running}
          loading={running === 'check'} onClick={() => void run('check')}>
          检查连接状态
        </Button>,
      )}
      {error && <Alert type="error" message={error} showIcon />}
      {result && <section className="doctor-panel" aria-label="飞书接入检查结果" aria-live="polite">
        <header className="doctor-panel__head"><strong>{result.mode === 'mock' ? '模拟模式' : '真实通道'}</strong>
          <span>待处理 {result.checks.filter(c => c.status === 'fix').length} 项</span></header>
        <ul className="doctor-panel__list">
          {result.checks.map(item => <li key={item.id} className={'doctor-panel__row doctor-panel__row--' + (item.status === 'fix' ? 'fail' : item.status)}>
            <span className="doctor-panel__status">{{ pass: '通过', fix: '待处理', manual: '需核实' }[item.status]}</span>
            <div className="doctor-panel__body"><strong className="doctor-panel__title">{item.title}</strong>
              <span className="doctor-panel__detail">{item.detail}</span>
              {item.id === 'callback' && result.redirectUri && <Typography.Text copyable>{result.redirectUri}</Typography.Text>}
            </div>
          </li>)}
        </ul>
        {result.checks.some(c => c.id === 'list' && c.status === 'pass') &&
          <Button loading={running === 'groups'} disabled={!!running} onClick={() => void run('groups')}>查找可接收的群</Button>}
        {groups && <div>
          <p>找到群名，复制旁边的群 ID，填入「高级配置 → 飞书 → 接收普通发言的群」。{groups.reason}</p>
          <input type="search" aria-label="筛选群名" placeholder="输入群名筛选" value={keyword} onChange={e => setKeyword(e.target.value)} />
          {visibleGroups.slice(0, 20).map(g => <p key={g.id}>{g.name} <Typography.Text copyable>{g.id}</Typography.Text></p>)}
          {visibleGroups.length > 20 && <p>仅展示前 20 个结果，请缩小范围。</p>}
          {!visibleGroups.length && <p>未找到可见的群聊。</p>}
        </div>}
      </section>}
  </>;
}
