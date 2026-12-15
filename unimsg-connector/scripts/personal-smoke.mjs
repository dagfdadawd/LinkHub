// 只启动可控的本地命令替身。不会读取本机 .env、调用真实钉钉或启动授权。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
const here=dirname(fileURLToPath(import.meta.url));
const data=mkdtempSync(join(tmpdir(),'linkhub-offline-personal-'));
const token=randomBytes(32).toString('hex');
const port=await new Promise(resolve=>{
  const s=createServer(); s.listen(0,'127.0.0.1',()=>{const n=s.address().port;s.close(()=>resolve(n));});
});
const keep=/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|TEMP|TMP|WINDIR|LANG|SYSTEMDRIVE)$/i;
const log=join(data,'fake-only.ndjson');
const env={
  ...Object.fromEntries(Object.entries(process.env).filter(([key])=>keep.test(key))),
  HOME:data,APPDATA:data,USERPROFILE:data,LOCALAPPDATA:data,
  LINKHUB_SKIP_ENV_FILE:'true',SERVER_HOST:'127.0.0.1',SERVER_PORT:String(port),DATA_DIR:data,
  AUTH_REQUIRE_LOGIN:'false',API_TOKEN:token,DWS_CONFIG_DIR:join(data,'mock-dws'),
  DWS_BIN:'"'+process.execPath+'" "'+join(here,'fake-dws.mjs')+'"',
  FAKE_DWS_AUTHENTICATED:'true',FAKE_DWS_SENT_LOG:log,FAKE_DWS_STATE_FILE:join(data,'fake.json'),
  FEISHU_MODE:'mock',MAIL_MODE:'mock',WECHAT_MODE:'mock',LLM_PROVIDER:'mock',
  DINGTALK_MODE:'auto',DINGTALK_IDENTITY:'user',DINGTALK_USER_RECEIVE:'false',DINGTALK_STREAM:'false',
};
const child=spawn(process.execPath,['--import','tsx','src/index.ts'],{
  cwd:join(here,'../packages/server'),env,windowsHide:true,stdio:'ignore',
});
const api=async(path,input,code=200)=>{
  const r=await fetch('http://127.0.0.1:'+port+'/api/'+path,{
    method:input?'POST':'GET',body:input?JSON.stringify(input):undefined,
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},signal:AbortSignal.timeout(12000),
  });
  assert.equal(r.status,code,path+' HTTP '+r.status);
  return (await r.json());
};
try{
  let ready=false;
  for(let i=0;i<90;i++){
    if(child.exitCode!==null)throw Error('后端启动失败。');
    try {ready=(await api('health')).ok;}catch{}
    if(ready)break;
    await delay(200);
  }
  assert(ready);
  const health=await api('health');
  assert.equal(health.modes.dingtalk,'mock');
  assert.equal(health.identities.dingtalk.send,'user');
  const accounts=await api('contacts?platform=dingtalk');
  const group=accounts.data.items.find(c=>c.type==='group');
  assert.equal(group.id,'cid-fake-schedule');
  const search=await api('contacts?platform=dingtalk&q='+encodeURIComponent('周宁'));
  const person=search.data.items[0];
  assert.equal(person.dingtalkRecipient.type,'openDingTalkId');
  assert.equal(person.dingtalkRecipient.id,'fake-open-zhou');
  console.log('PASS 离线命令替身 · 未配置机器人，按姓名选人并查到已加入的群');
  for(const row of [person,group]){
    const ack=await api('messages/compose',{platform:'dingtalk',conversationType:row.type,
      conversationId:row.id,identity:'user',text:'模拟核对场地',dingtalkRecipient:row.dingtalkRecipient},202);
    let msg;
    for(let i=0;i<60;i++){
      msg=(await api('messages/'+ack.taskId)).data;
      if(['synced','failed'].includes(msg.status))break;
      await delay(150);
    }
    // dws 离线替身主动声明 simulated。适配器应如实写 mock，不得伪造本人身份投递。
    assert.equal(msg.status,'synced');
    assert.equal(msg.delivery?.mode,'mock');
    assert.equal(msg.delivery?.identity,undefined);
  }
  await api('messages/compose',{platform:'dingtalk',text:'不指定收件人'},400);
  const seeds=await api('messages/practice',{},201);
  await api('messages/'+seeds.data.traceId+'/forward',{platform:'dingtalk',conversationId:person.id},400);
  const lines=readFileSync(log,'utf8').trim().split('\n').map(r=>JSON.parse(r).arguments);
  assert.equal(lines.length,2);
  assert.equal(lines[0].openDingtalkId,person.id);
  assert.equal(lines[1].openConversationId,group.id);
  console.log('PASS 离线命令替身 · 单聊与群聊分别接收正确的目标参数，空目标和演练外转均被拒绝');
  console.log('OFFLINE ONLY · 未向平台提交任何消息，无外部送达或已读证据。');
} finally {
  if(child.exitCode===null){
    const stopped=new Promise(resolve=>child.once('exit',resolve));
    child.kill();
    await stopped;
  }
  if(existsSync(data) && dirname(data)===tmpdir() && data.startsWith(join(tmpdir(),'linkhub-offline-personal-')))
    rmSync(data,{recursive:true,force:true});
}
