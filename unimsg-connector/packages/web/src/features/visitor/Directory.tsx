import { useEffect, useState } from 'react';
import { App, Button, Input, Modal, Select, Segmented, QRCode } from 'antd';
import { SearchOutlined, UserOutlined, TeamOutlined, LinkOutlined, CopyOutlined, ArrowLeftOutlined } from '@ant-design/icons';
import { PRACTICE_DIRECTORY, PRACTICE_CASE, practiceConversation, type PracticeContact } from '@unimsg/shared';
import { PlatformGlyph } from '../../components/PlatformGlyph';
import { useNavigate } from 'react-router-dom';
import { MockApi } from '../../services/mock/mockApi';
import { services, store } from '../../store';
import { linked, requestId, visitorRequest, type Grant } from '../../services/visitor';
import { useAppState } from '../../hooks/useAppState';
import { filesToAttachments } from '../../utils/attachments';
import { exampleFile } from './exampleFile';
import { invitationUrl } from '../../services/shareTransport';

export type Tool = 'directory' | 'receive' | 'send' | 'invite';
const titles: Record<Tool,string> = { directory:'演练通讯录', receive:'模拟一条新消息', send:'主动发信', invite:'邀请另一人对话' };
const name = (c:PracticeContact) => c.label + ' · ' + c.title + (c.kind === 'group' ? '（群聊）' : '（单聊）');
const local = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);
export function Directory({initial,grant,onClose,onGrant,here}:{
  initial:Tool; grant:Grant|null; onClose:()=>void; onGrant:(v:Grant|null)=>void; here?:string;
}) {
  const [tool,change] = useState<Tool>(initial);
  const [filter, setFilter] = useState('全部');
  const [query,setQuery] = useState('');
  const [contact,pick] = useState(PRACTICE_DIRECTORY.find(c=> initial==='invite' &&
    (grant ? grant.key===c.key : practiceConversation(c).id===here)) || PRACTICE_DIRECTORY[0]);
  const [member,setMember] = useState(grant && contact.key===grant.key && initial==='invite' ? grant.member : contact.members[0]);
  const [text,setText] = useState(initial==='receive'?contact.sample:'');
  const [attach,setAttach] = useState(false);
  const [busy,setBusy] = useState(false);
  const [link,setLink] = useState('');
  const [issue,setIssue] = useState('');
  const {message} = App.useApp();
  const navigate = useNavigate();
  const state=useAppState();
  useEffect(()=>{ if (!grant) setLink(''); },[grant]);
  const choose = (c:PracticeContact,next:Tool) => {
    pick(c); change(next); setMember(c.members[0]); setAttach(false); setIssue('');
    setText(next==='receive'?c.sample:'');
  };
  const go = (id:string) => {
    onClose(); store.resetFilters(); navigate('/inbox/'+encodeURIComponent(id));
  };
  const dialog = async (close = false) => {
    if(busy) return;
    setBusy(true); setIssue('');
    try {
      if(tool==='invite') {
        if (close) {
          await visitorRequest('experience/invite',{close:true});
          setLink(''); onGrant(null); onClose(); void message.success('已结束邀请，旧链接立即失效。');
        } else {
          const result=await visitorRequest<{invitation:string;expires:number}>('experience/invite',{contact:contact.key,member});
          const url = invitationUrl(location.href,result.invitation);
          onGrant({key:contact.key,member,expires:result.expires}); setLink(url);
        }
        return;
      }
      if (tool==='receive') {
        const api=services.api;
        const result=api instanceof MockApi
          ? api.reviewInbound(PRACTICE_DIRECTORY.indexOf(contact),text,member)
          : await api.practice!({platform:contact.platform, text:text.trim(),requestId:requestId(),contact:contact.key,member});
        if(linked) await store.refresh();
        go(result.traceId);
        void message.success('已收到来自「'+contact.title+'」的演练消息。');
      }
      if(tool==='send') {
        const c=practiceConversation(contact);
        const id=await store.compose({platform:contact.platform,conversationId:c.id,conversationTitle:c.title,
          conversationType:c.type,text:text.trim(), ...(attach?{attachments:await filesToAttachments([exampleFile()])}:{})});
        go(id);
        void message.success('已模拟发信给「'+contact.title+'」。');
      }
    } catch(e) { setIssue(e instanceof Error ? e.message : '操作未完成，请重试。'); }
    finally { setBusy(false); }
  };
  const matches = PRACTICE_DIRECTORY.filter(c=>(filter==='全部'||c.label===filter) &&
    [c.title,c.label,...c.members,c.kind==='group'?'群聊':'单聊'].some(s=>s.includes(query.trim())));
  return <Modal title={titles[tool]} open width={610} footer={null} onCancel={onClose}
      className="guest-modal" maskClosable={!busy} closable={!busy}>
    {tool==='directory' ? <div className="guest-directory">
      <p>选择联系人或群，主动发信或模拟对方发言。这里只列出演练对象。</p>
      <Input prefix={<SearchOutlined />} allowClear aria-label="搜索演练通讯录" placeholder="搜姓名、平台、群名或群成员"
        value={query} onChange={e=>setQuery(e.target.value)} />
      <Segmented block value={filter} options={['全部',...PRACTICE_CASE.map(x=>x.label).reverse()]} onChange={v=>setFilter(String(v))}/>
      <div className="guest-list">
        {matches.length===0 && <p>没有匹配的联系人或群。可以试试“林悦”。</p>}
        {matches.map(c=>{
          const last=state.messages.find(row=>row.conversation?.id===practiceConversation(c).id);
          return <div key={c.key} className="guest-row" data-contact={c.key}>
            <span className={'guest-avatar '+c.platform}>{c.kind==='group'?<TeamOutlined/>:<UserOutlined/>}</span>
            <div><strong>{c.title}</strong><small><PlatformGlyph platform={c.platform} size={13}/>{c.label} · {c.kind==='group'?c.members.join('、'):'单聊'}</small></div>
            <div className="guest-row__actions">
              {last && <Button type="text" size="small" onClick={()=>go(last.traceId)}>打开</Button>}
              <Button size="small" onClick={()=>choose(c,'receive')}>来信</Button>
              <Button size="small" type="primary" onClick={()=>choose(c,'send')}>发信</Button>
              {linked && <Button type="text" size="small" aria-label={'邀请'+c.title} title="邀请另一人" icon={<LinkOutlined/>}
                onClick={()=>choose(c,'invite')}/>}
            </div>
          </div>;
        })}
      </div>
    </div> : <div className="review-dialog">
      {!link && <>
        <label htmlFor="guest-select">{tool==='send'?'发送到':tool==='invite'?'共享会话':'来源会话'}</label>
        <Select id="guest-select" aria-label="选择演练会话" value={contact.key} onChange={key=>choose(PRACTICE_DIRECTORY.find(c=>c.key===key)!,tool)}
          options={PRACTICE_DIRECTORY.map(c=>({value:c.key,label:name(c)}))} />
        {tool!=='send' && contact.kind==='group' && <div className="guest-member"><span>发言成员</span>
          <Segmented options={contact.members} value={member} onChange={v=>setMember(String(v))}/></div>}
      </>}
      {tool==='invite' ? <>
        <p>另一人可以用手机或电脑读取并回复指定会话，包括其中已有的测试内容和临时文本附件。链接有效 10 分钟，任何持有者均可使用，请只分享给参与体验的人。</p>
        {grant && <div className="guest-grant">
          <span>已邀请 {PRACTICE_DIRECTORY.find(c=>c.key===grant.key)?.title} · {grant.member}，{new Date(grant.expires).toLocaleTimeString('zh-CN',{hour12:false})} 到期</span>
          <Button danger type="text" onClick={()=>void dialog(true)} loading={busy}>结束邀请</Button></div>}
        {link && <div className="guest-invite" style={local?{display:'block'}:undefined}>
          {!local && <QRCode value={link} size={160} errorLevel="M" bordered={false} />}
          <div><p>{local?'当前是本机地址，请在同一台电脑的另一浏览器或新窗口中打开。':'扫码，或在另一台设备打开下方地址。'}</p>
            <Input readOnly aria-label="对话邀请链接" value={link} onFocus={e=>e.target.select()}/>
            <Button icon={<CopyOutlined/>} onClick={async()=>{try{await navigator.clipboard.writeText(link);void message.success('已复制邀请链接');}
              catch {setIssue('浏览器未允许自动复制，请选中上方链接复制。');}}}>复制链接</Button>
            <Button type="link" href={link} target="_blank" rel="noopener noreferrer">在新窗口体验</Button>
          </div>
        </div>}
      </> : <>
        <label htmlFor="review-message">{tool==='send'?'发信内容':'来信内容'}</label>
        <Input.TextArea id="review-message" value={text} onChange={e=>setText(e.target.value)}
          placeholder="只填写虚构的测试内容" rows={4} showCount maxLength={tool==='send'?2000:500}/>
        {tool==='send' && <label className="guest-testfile"><input type="checkbox" checked={attach} onChange={e=>setAttach(e.target.checked)}/>附带示例文件「答辩安排表.txt」</label>}
        <p>平台收发为模拟。{linked?'当前演练保存在临时服务中，受邀者能够查看指定会话。':'数据仅在本页，刷新即重置。'}请勿使用真实资料。</p>
      </>}
      {issue && <p className="guest-error" role="alert">{issue}</p>}
      <div className="guest-control">
        <Button type="text" disabled={busy} icon={<ArrowLeftOutlined/>} onClick={()=>{setLink('');change('directory');}}>通讯录</Button>
        <Button disabled={busy} onClick={onClose}>{link?'返回收件箱':'取消'}</Button>
        {!link && <Button type="primary" loading={busy} disabled={tool!=='invite'&&!text.trim()&&!attach}
          onClick={()=>void dialog()}>{tool==='invite'?grant?'换新链接并停用旧链接':'生成邀请链接':tool==='send'?'模拟发送':'放进收件箱'}</Button>}
      </div>
    </div>}
  </Modal>;
}
