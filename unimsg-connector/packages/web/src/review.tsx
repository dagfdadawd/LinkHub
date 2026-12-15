import { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter, Navigate, NavLink, Route, Routes, useNavigate, useLocation } from 'react-router-dom';
import { Button, Modal, Spin, App, Tabs } from 'antd';
import { ContactsOutlined, PlusOutlined, HistoryOutlined, LinkOutlined, QuestionCircleOutlined, RedoOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { PRACTICE_DIRECTORY } from '@unimsg/shared';
import 'dayjs/locale/zh-cn';
import { ThemeProvider } from './app/ThemeProvider';
import { InboxPage } from './features/inbox/InboxPage';
import { TodosPage } from './features/todos/TodosPage';
import { TraceReplay } from './features/trace/TraceReplay';
import { Directory, type Tool } from './features/visitor/Directory';
import { Partner } from './features/visitor/Partner';
import { useSettingsNavigation } from './features/settings/useSettingsNavigation';
import { useAppState } from './hooks/useAppState';
import { services, store } from './store';
import { beginVisitor, linked, resetVisitor, watchVisitor, type Grant } from './services/visitor';
import { EmitterRealtime } from './services/realtime';
import './styles/app.css';
import './styles/review.css';
import './styles/visitor.css';

dayjs.locale('zh-cn');
const first = '/inbox/case-feishu';
function Review() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { tab, traceId, setSettings } = useSettingsNavigation();
  const state = useAppState();
  const [tool, select] = useState<Tool|null>(null);
  const [help, setHelp] = useState(false);
  const [grant,setGrant] = useState<Grant|null>(null);
  const [startError, setError] = useState('');
  const { modal }=App.useApp();
  useEffect(() => {
    let off:(()=>void)|undefined, cancelled=false;
    void (async()=>{
      if(linked) await beginVisitor();
      if(cancelled)return;
      await store.init();
      if(linked && !cancelled && services.realtime instanceof EmitterRealtime)
        off=watchVisitor(services.realtime,setGrant,()=>setError('本次演练已结束，重新打开即可获得独立的新案例。'));
    })().catch(e=>setError(e instanceof Error ? e.message : '无法打开本次体验。'));
    return ()=>{cancelled=true;off?.();};
  }, []);
  const activeId = pathname.split('/')[2] || 'case-feishu';
  const current = state.messages.find(row => row.traceId === activeId);
  const task = state.messages.find(m=>m.traceId==='case-feishu');
  const sharedChat = PRACTICE_DIRECTORY.find(c=>c.key===grant?.key);
  const note = task?.done && task.reply ? '已回复并完成。打开「查看回放」核对状态，或添加一条新来信。'
    : task?.reply ? '已回复陈老师。在「更多操作」中标记完成，再查看回放。'
    : task?.type==='todo' ? '待办已建好。核对草稿，附上示例文件，再发给陈老师。'
    : '勾选钉钉的原文，放入草稿，转为待办后回复陈老师。';
  const reset = () => modal.confirm({ title:'重新开始演练？',
    content:linked?'将清空当前体验中的消息、待办和临时附件，同时结束邀请。':'将清空本页的操作，恢复最初的两条来信。',
    okText:'重新开始',cancelText:'继续本次',onOk:resetVisitor });
  if (startError || state.error) return <div className="guest-notice"><h1>LinkHub 钉钉和飞书演练</h1>
    <p>{startError||state.error}</p><Button type="primary" onClick={()=>location.reload()}>重新打开</Button></div>;
  if(!state.initialized||state.loading) return <div className="guest-notice"><Spin />正在准备独立案例…</div>;
  return <div className="review-shell">
    <header className="review-head">
      <a className="review-brand" href="#/inbox/case-feishu" onClick={()=>store.resetFilters()}><img src="/favicon.svg" width="30" height="30" alt=""/>LinkHub</a>
      <span className="review-badge">{linked?'联机演练':'浏览器演练'}</span>
      <nav><NavLink to={first} onClick={() => store.resetFilters()} className={() => pathname.startsWith('/inbox') ? 'active' : ''}>收件箱</NavLink>
        <NavLink to="/todos">待办</NavLink>
        <button type="button" onClick={()=>select('directory')} aria-label="通讯录"><ContactsOutlined aria-hidden="true" />通讯录</button>
      </nav>
      <div className="review-actions">
        <Button type="text" aria-label="演练说明" icon={<QuestionCircleOutlined />} onClick={() => setHelp(true)}>演练说明</Button>
        <Button aria-label="查看回放" icon={<HistoryOutlined />} onClick={() => setSettings('trace', current?.traceId || state.messages[0]?.traceId)}>查看回放</Button>
        {linked && <Button aria-label="邀请对话" icon={<LinkOutlined/>} onClick={()=>select('invite')}>{grant?'邀请中':'邀请对话'}</Button>}
        <Button type="primary" aria-label="模拟来信" icon={<PlusOutlined />} onClick={() => select('receive')}>模拟来信</Button>
      </div>
    </header>
    <div className="review-instruction">
      <button className="guest-task" onClick={()=>{store.resetFilters();navigate(first);}}>核对答辩安排</button>
      {sharedChat ? <button className="guest-sharing" onClick={()=>select('invite')}>正在共享「{sharedChat.title}」的消息和附件</button>
        : <span>{note}</span>}
      <small>{linked ? state.connection==='connected'?'临时联机，平台模拟。':'连接中断，正在重连…' : '仅本页模拟，刷新重置。'}</small>
      <button className="guest-reset" aria-label="重置演练" onClick={reset}><RedoOutlined/>重置</button>
    </div>
    <main className="review-content">
      <Routes>
        <Route path="/inbox/:traceId?" element={<InboxPage />} />
        <Route path="/todos" element={<TodosPage />} />
        <Route path="*" element={<Navigate to={first} replace />} />
      </Routes>
    </main>
    {tab === 'trace' && <Modal open title="操作记录" footer={null} width={960} className="review-trace" onCancel={() => setSettings(null)}>
      <TraceReplay traceId={traceId} onTraceChange={id => setSettings('trace', id)} />
    </Modal>}
    {tool && <Directory initial={tool} grant={grant} onGrant={setGrant} here={current?.conversation?.id} onClose={()=>select(null)}/>}
    <Modal open={help} title="在三个平台之间核对同一件事" onCancel={() => setHelp(false)}
      footer={<Button type="primary" onClick={() => { setHelp(false); store.resetFilters(); navigate(first); }}>回到陈老师的会话</Button>}>
      <Tabs items={[
        { key:'how', label:'演练步骤',children:<div className="review-dialog">
          <p>1. 陈老师在飞书询问教室、签到与设备。勾选「跨平台核对」里的两条来源，放入草稿。</p>
          <p>2. 转为待办并保存。编辑草稿，点击「示例文件」和「发送回复」。通过更多操作标记完成，再查看回放。</p>
          <p>3. 在「通讯录」按姓名或群名查找，点击「发信」主动对话。「模拟来信」可以切换群成员，尝试把签到时间改为 13:15，再回陈老师的会话核对。</p>
          <p>{linked?'4. 「邀请对话」可请另一人打开指定会话，网页间可传测试文字和 .txt 文件。一个工作台同时保留一个邀请。30 分钟无操作、最长两小时或服务重启后清空。':'本页只在当前浏览器运行，刷新后恢复最初的两条消息。文件只展示名称、格式与大小。'}</p>
          <p>平台收发和同步均为模拟。只输入虚构内容，勿使用真实资料或密钥。</p>
        </div> },
        {key:'connect',label:'真实平台接入', children:<div className="review-dialog">
          <p>公开演练不收集凭据。请在本人电脑打开标准版「连接账号」，再按通道填写参数或授权。</p>
          <p><b>飞书</b>　填写 App ID、App Secret 与回调地址，检查用户权限、应用发布范围和通讯录授权。</p>
          <p><b>钉钉</b>　机器人使用 Client ID 与 Client Secret。本人收发需组织允许 dws 并由本人登录。</p>
          <p><b>Windows 桌面会话</b>　本人选取名称或消息，核对后收录。回复先粘贴到原客户端，由本人确认目标并发送。</p>
        </div> }
      ]}/>
    </Modal>
  </div>;
}
const peer = /^#\/partner\/([\w-]{43})$/.exec(location.hash)?.[1];
ReactDOM.createRoot(document.getElementById('root')!).render(
  <ThemeProvider><HashRouter future={{v7_startTransition:true,v7_relativeSplatPath:true}}>
    {peer?<Partner access={peer}/>:<Review/>}
  </HashRouter></ThemeProvider>,
);
