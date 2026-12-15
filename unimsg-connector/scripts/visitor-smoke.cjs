// Runs only the bundled visitor app on a fresh loopback port. All messages are fixtures.
const cp=require('node:child_process'), path=require('node:path'), fs=require('node:fs'),net=require('node:net')
const assert=require('node:assert/strict'),{setTimeout:delay}=require('node:timers/promises')
const folder=path.resolve(__dirname,'..',process.argv[2]||'dist/visitor')
let child
const portfree=()=>new Promise(resolve=>{let s=net.createServer();s.listen(0,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>resolve(port))})})
async function start(){
 const port=await portfree()
 const base='http://127.0.0.1:'+port
 {
 const env={...process.env,PORT:''+port,LINKHUB_BIND:'127.0.0.1',LLM_PROVIDER:'real',MAIL_ENABLED:'true',FEISHU_MODE:'real',STORAGE:'sqlite'}
 for (const k of Object.keys(env)) if(/^(NODE_PATH|FEISHU_APP_|OPENAI_)/i.test(k)) delete env[k]
 const log='ignore'
 child=cp.spawn(process.execPath,['server.cjs'],{windowsHide:true,cwd:folder,env,stdio:['ignore',log,log]})
 }
 for(let i=0;i<110;i++){
  if(child && child.exitCode!==null)throw Error('startup exit '+child.exitCode)
  try{let res=await (await fetch(base+'/api/health')).json();if(res.visitor===1)return base}catch{}
  await delay(130)
 }
 throw Error('health timeout')
}
async function stop(){if(child && child.exitCode===null){let done=new Promise(r=>child.once('exit',r));child.kill();await done}}
async function main(){
 const base=await start()
 console.log('PASS isolated startup')
 const request=async (route,key,body,expect=200,method=body?'POST':'GET')=>{
 const res=await fetch(base+'/api/'+route,{method,headers:{'Content-Type':'application/json',...(key?{authorization:'Bearer '+key}:{})},body:body?JSON.stringify(body):undefined})
 if(route.startsWith('partner/files/')&&res.ok)return res.text()
 const o=await res.json()
 assert.equal(res.status,expect,route+' '+res.status+' '+(o.error||''));return o
 }
 const health=await request('health')
 assert.ok(Object.values(health.modes).every(m=>m==='mock'))
 const guest1=(await request('experience','',{},201)).access
 const guest2=(await request('experience','',{},201)).access
 assert(guest1!==guest2)
 const rows=(await request('messages',guest1)).data
 assert.equal(rows.length,3)
 assert.equal(rows.find(o=>o.platform==='feishu').traceId,'case-feishu')
 await request('messages','',null,401)
 for(const p of ['auth/register','auth/login','app-config','desktop','ingest','webhook/feishu','messages/claim','messages/demo','doctor','auto-rules','mail/accounts'])await request(p,guest1,{},403)
 console.log('PASS 3 seed messages, guest isolation, 401 and 11 blocked operations')
 const invite=(await request('experience/invite',guest1,{contact:'dingtalk',member:'林悦'},201)).invitation
 await request('messages',invite,null,401)
 const received=await request('partner',invite,null)
 assert.equal(received.lines.length,1)
 assert.equal(received.title,'赛务协调群')
 const event={text:'教室确认 B308',requestId:'receipt-test-123'}
 await request('partner',invite,event,201)
 assert((await request('partner',invite,event,201)).duplicate)
 const msg=(await request('messages',guest1)).data.find(m=>m.body===event.text)
 assert(msg && msg.sender.name==='林悦')
 await request('messages/'+msg.traceId,guest2,null,404)
 const updates=await request('experience/updates?after=0',guest1)
 assert(updates.data.some(m=>m.body===event.text))
 console.log('PASS origin locked to selected member, incoming request deduplicated, no cross-visitor visibility')
 const file='联机传输测试 B308\n'
 const attachments=[{name:'教室.txt',mimeType:'text/plain',size:Buffer.byteLength(file),contentBase64:Buffer.from(file).toString('base64')}]
 await request('messages/'+msg.traceId+'/todo',guest1,{title:'确认校区'},200)
 await request('messages/'+msg.traceId+'/reply',guest1,{text:'已核对 B308',attachments},202)

 await delay(550)
 await request('messages/'+msg.traceId+'/done',guest1,{},200)
 const t=await request('messages/trace/'+msg.traceId,guest1)
 assert.equal(t.data[0].done,true)
 assert.equal(t.data[0].delivery.mode,'mock')
 assert.equal(t.data[0].status,'synced')
 assert(t.log.some(e=>e.event==='todo_added'))
 const peer=await request('partner',invite,null)
 const line=peer.lines.find(l=>l.body==='已核对 B308')
 assert(line?.files.length===1,JSON.stringify(peer.lines.map(l=>[l.who,l.files.length])))
 assert.equal(await request('partner/files/'+line.files[0].id,invite,null),file)
 console.log('PASS task + reply + .txt byte match + complete, events',t.log.map(e=>e.event).join(' > '))
 const chats=['dingtalk','feishu','feishu-group','dingtalk-direct']
 for(const k of chats){
  const a=await request('messages/compose',guest1,{platform:k.split('-')[0],conversationId:'practice:session:'+k,text:'请确认设备和签到时间'},202)
  const b=await request('messages/'+a.message.traceId,guest1)
  assert.equal(b.data.conversation.id,'practice:session:'+k)
  assert.equal(b.data.delivery.mode,'mock')
 }
 await request('messages/compose',guest1,{platform:'dingtalk',conversationId:'practice:session:feishu',text:'拒绝'},400)
 await request('messages/'+msg.traceId+'/reply',guest1,{text:'拒绝',attachments:[{...attachments[0],name:'test.exe'}]},400)
 const inv2=(await request('experience/invite',guest1,{contact:'feishu',member:'陈老师'},201)).invitation
 await request('partner',invite,null,410)
 await request('partner/files/'+line.files[0].id,inv2,null,404)
 const view2=await request('partner',inv2,null)
 assert(!JSON.stringify(view2).includes('B308'))
 await request('experience/reset',guest1,{},200)
 await request('partner',inv2,null,410)
 await request('messages',guest1,null,401)
 assert.equal((await request('messages',guest2)).data.length,3)
 await request('experience/reset',guest2,{},200)
 console.log('PASS all 6 targets, invalid target & attachment refused, invite rotation and reset')
}
if(require.main===module)main().catch(e=>{console.error(e.message.slice(0,500));process.exitCode=1}).finally(stop)
