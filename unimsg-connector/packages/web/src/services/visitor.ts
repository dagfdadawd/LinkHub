import { PRACTICE_CASE, PRACTICE_DIRECTORY, practiceConversation, type Platform, type UnifiedMessage } from '@unimsg/shared';
import { HttpApi } from './httpApi';
import { shareFetch } from './shareTransport';
import { demoAppConfig, demoOnboarding } from './mock/mockApi';
import { EmitterRealtime } from './realtime';

export const linked = import.meta.env.VITE_REVIEW === 'true' && typeof document !== 'undefined'
  && document.querySelector('meta[name="linkhub-visitor"]')?.getAttribute('content') === 'v1';
const keyName = 'linkhub.experience.v1';
let access = '';
export function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join('');
}
export const visitorToken = () => access;
export class VisitorApi extends HttpApi {
  protected override sendRequest(url:string,init:RequestInit) {
    return shareFetch(url,init);
  }
  // 访客只访问演练名录，平台配置与授权均不进入访客服务。
  override async accounts() {
    return PRACTICE_CASE.map(({platform,label}) => ({ platform,label,configured:false,
      policy:'mock' as const,mode:'mock' as const,canReceive:false,canSend:false,missing:[],reason:'演练平台' }));
  }
  override async contacts(platform: Platform, query = '') {
    return { platform,available:true,source:'演练通讯录',items:PRACTICE_DIRECTORY.filter(x =>
      x.platform === platform && x.title.includes(query.trim())).map(x => ({
        id:practiceConversation(x).id,name:x.title,type:x.kind })) };
  }
  override async onboarding() { return demoOnboarding(); }
  override async getAppConfig() { return demoAppConfig(); }
}

export class VisitorError extends Error {
  constructor(readonly status:number, message:string) { super(message); }
}
export async function visitorRequest<T>(path:string, body?:object, key = access): Promise<T> {
  if (!linked) throw new Error('浏览器演练不使用联机服务。');
  const response = await shareFetch('/api/' + path,{
    method: body ? 'POST':'GET',
    headers:{ ...(key ? {Authorization:'Bearer '+key} : {}),...(body?{'Content-Type':'application/json'}:{}) },
    signal:typeof AbortSignal.timeout==='function'?AbortSignal.timeout(9000):undefined, body:body?JSON.stringify(body):undefined,
  });
  const data=await response.json().catch(()=>({ok:false,error:'演练服务暂时不可用，请检查完整作品链接或稍后重试。'}));
  if (!response.ok || !data.ok) throw new VisitorError(response.status, data.error || '暂时无法连接演练服务。');
  return data;
}
export async function beginVisitor() {
  let old = '';
  try { old = sessionStorage.getItem(keyName) || ''; } catch { /* 浏览器禁用存储时，本次仍可使用 */ }
  let result;
  try { result = await visitorRequest<{access:string}>('experience',{},old); }
  catch (e) {
    if (!(e instanceof VisitorError && e.status===410)) throw e;
    result = await visitorRequest<{access:string}>('experience',{},'');
  }
  access=result.access;
  try { sessionStorage.setItem(keyName,access); } catch { /* 仅内存 */ }
}
export async function resetVisitor() {
  if (linked && access) {
    try { await visitorRequest('experience/reset',{}); }
    catch (e) { if (!(e instanceof VisitorError && e.status===401)) throw e; }
  }
  try { sessionStorage.removeItem(keyName); } catch { /* 仅内存 */ }
  location.hash = '/inbox/case-feishu';
  location.reload();
}
export type Grant = { key:string; member:string; expires:number };
/** 版本号只前进。使用短轮询，托管平台无需支持连接升级。 */
export function watchVisitor(realtime:EmitterRealtime,onInvite:(invite:Grant|null)=>void,onEnd:()=>void) {
  let after=0,stopped=false,timer=0,prev='',failures=0;
  const poll=async()=>{
    try {
      const data=await visitorRequest<{version:number;data:UnifiedMessage[];invite:Grant|null}>('experience/updates?after='+after);
      if (stopped) return;
      realtime.setStatus('connected');
      for (const msg of data.data) realtime.emit({ type:'message.updated',data:msg });
      after=data.version;
      const next=JSON.stringify(data.invite);
      if (next!==prev) {onInvite(data.invite); prev=next;}
      failures=0;
    } catch (e) {
      if(stopped)return;
      if (e instanceof VisitorError && e.status===401) {onEnd(); return;}
      failures++;
      realtime.setStatus('reconnecting');
    }
    if (!stopped) timer=window.setTimeout(poll, failures?Math.min(12000,failures*1800):document.hidden?3000:1250);
  };
  void poll();
  return ()=>{stopped=true; window.clearTimeout(timer);};
}
