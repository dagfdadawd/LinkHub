import { useEffect, useRef, useState } from 'react';
import { Button, Input, Spin } from 'antd';
import { DownloadOutlined, SendOutlined } from '@ant-design/icons';
import { linked, requestId, VisitorError, visitorRequest } from '../../services/visitor';
import { shareFetch } from '../../services/shareTransport';

interface Conversation {
  version:number; title:string; member:string; label:string; kind:'p2p'|'group'; expires:number;
  lines:{who:string;body:string;at:string;fromHost:boolean;files:{id:string;name:string}[]}[];
}

export function Partner({access}:{access:string}) {
  const [data,show]=useState<Conversation>();
  const [draft,edit]=useState('');
  const [sending,busy]=useState(false);
  const [issue,alert]=useState('');
  const [closed,end]=useState(false);
  const [retrying,setRetrying]=useState(false);
  const ref=useRef<HTMLDivElement>(null);
  const nonce=useRef('');
  const refresh=useRef<() => void>(()=>{});
  useEffect(()=>{
    if(!linked) { end(true);return; }
    let current=-1, timer=0, stopped=false, checking=false;
    const update=async()=>{
      if(stopped||checking)return;
      checking=true;
      window.clearTimeout(timer);
      try {
        const x=await visitorRequest<Conversation>('partner?after='+current,undefined,access);
        if(stopped)return;
        if(x.lines && x.version>current) { show(x); current=x.version; }
        setRetrying(false);
      } catch(e) {
        if(stopped)return;
        if(e instanceof VisitorError && (e.status===410||e.status===401)){ end(true); stopped=true;return; }
        if(e instanceof VisitorError && (e.status===403 || e.status===502)) alert(e.message);
        setRetrying(true);
      } finally { checking=false; }
      if(!stopped)timer=window.setTimeout(update,document.hidden?4000:1300);
    };
    refresh.current=()=>void update();
    void update();
    return ()=>{stopped=true;window.clearTimeout(timer);};
  },[access]);
  useEffect(()=>{ const box=ref.current; if(box)box.scrollTop=box.scrollHeight; },[data?.lines.length]);
  const send=async()=>{
    if(!draft.trim()||sending)return;
    busy(true); alert('');
    if(!nonce.current)nonce.current=requestId();
    try {
      await visitorRequest('partner',{text:draft.trim(),requestId:nonce.current},access);
      edit('');nonce.current='';refresh.current();
    } catch(e) {
      if(e instanceof VisitorError && (e.status===410||e.status===401))end(true);
      else alert('发送未确认，请重试。原文已保留。');
    } finally {busy(false);}
  };
  const file=async(id:string,name:string)=>{
    try {
      const r=await shareFetch('/api/partner/files/'+encodeURIComponent(id),{
        headers:{authorization:'Bearer '+access},signal:typeof AbortSignal.timeout==='function'?AbortSignal.timeout(8000):undefined},true);
      if(!r.ok || !r.headers.get('content-type')?.startsWith('application/octet-stream'))throw new Error();
      const url=URL.createObjectURL(await r.blob());
      const a=document.createElement('a');
      a.download=name;a.href=url;a.click();
      window.setTimeout(()=>URL.revokeObjectURL(url),3000);
    } catch {alert('附件暂时不可用，请核对邀请是否已结束。');}
  };
  if(closed)return <div className="guest-notice"><h1>本次邀请已结束</h1><p>请让工作台重新生成邀请链接。</p></div>;
  if(!data)return <div className="guest-notice"><Spin/>{issue || (retrying?'服务暂时不可用，正在重连…':'正在打开会话…')}</div>;
  return <main className="guest-peer">
    <header><img src="/favicon.svg" width="32" alt=""/><strong>LinkHub</strong><span>双人演练</span></header>
    <section>
      <div className="guest-peer__heading">
        <h1>{data.title}<small>{data.label} · {data.kind==='group'?'群聊':'单聊'}</small></h1>
        <p>你以「{data.member}」发言，对方从 LinkHub 工作台回复。{retrying?'正在重连…':'网页联机，平台模拟。'}</p>
      </div>
      <div className="guest-peer__history" ref={ref} role="log" aria-live="polite">
        {!data.lines.length && <p>这里还没有消息，发一句话开始对话。</p>}
        {data.lines.map((line,i)=><article key={line.at+'-'+i} className={!line.fromHost && data.member===line.who?'mine':''}>
          <small>{line.who}　{new Date(line.at).toLocaleTimeString('zh-CN',{hour12:false})}</small>
          <div><span>{line.body}</span>
            {line.files.map(f=><button type="button" key={f.id} onClick={()=>void file(f.id,f.name)}>
              <DownloadOutlined/> {f.name}</button>)}
          </div>
        </article>)}
      </div>
      <div className="guest-peer__input">
        <Input.TextArea autoSize={{minRows:2,maxRows:5}} aria-label="对话内容" maxLength={500} placeholder="只输入测试文字，不填个人信息"
          value={draft} disabled={sending} onChange={e=>{edit(e.target.value);nonce.current='';}}
          onKeyDown={e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)&&!e.nativeEvent.isComposing){e.preventDefault();void send();}}}/>
        {issue&&<p role="alert" className="guest-error">{issue}</p>}
        <footer><small>{new Date(data.expires).toLocaleTimeString('zh-CN',{hour12:false})} 邀请到期</small>
          <Button type="primary" icon={<SendOutlined/>} loading={sending} disabled={!draft.trim()} onClick={()=>void send()}>发给工作台</Button></footer>
      </div>
    </section>
  </main>;
}
