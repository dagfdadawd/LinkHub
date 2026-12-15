/**
 * WorkBuddy 可选联机入口。仅挂载演练收件箱和受邀对话，不挂标准应用、
 * 平台授权、文件系统、Webhook、自动回复、桌面助手与管理路由。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express, { type ErrorRequestHandler, type Response } from 'express';
import { Platform, practiceDirectoryEntry, type OutboundAttachment } from '@unimsg/shared';
import { config, modeOf } from './config';
import { INVITE_LIFETIME, VisitorRoom, makeAccess, MAX_FILE, visitorTarget } from './services/visitorRoom';
import type { AuthedRequest } from './middlewares/auth';
import { normalizeAttachments } from './services/outbound';
import { attachmentDisposition } from './routes/messages';

const rooms = new Map<string, VisitorRoom>();
function prune(now = Date.now()) {
  for (const [key, room] of rooms) {
    if (room.expired(now)) rooms.delete(key);
    else if (room.invite && now >= room.invite.expires) room.invite = undefined;
  }
}
setInterval(prune, 60_000).unref();
const err = (res: Response, code: number, error: string) => { res.status(code).json({ok:false, error}); };
const maxRooms = 96;
const routeAllowed = (method: string, path: string) => {
  if (method === 'GET') return /^\/(?:capabilities|messages(?:\/(?:trace\/)?[\w-]+)?)$/.test(path);
  if (method === 'POST') return /^\/messages\/(?:compose|read-all|[\w-]+\/(?:reply|done|todo|snooze|read|unread|forward|reanalyze))$/.test(path);
  return method === 'PATCH' && /^\/messages\/[\w-]+\/(?:status|priority)$/.test(path);
};
if (process.env.LINKHUB_VISITOR !== '1' || !config.memoryOnly || config.usersFile ||
    config.llm.mode !== 'mock' || config.mail.accounts.length || Object.values(Platform).some(p => modeOf(p) !== 'mock')) {
  throw new Error('访客程序只允许在独立、全模拟、无本机账号的环境启动。请使用 visitor:build 的成品。');
}
const html = readFileSync(join(__dirname, 'public', 'index.html'), 'utf8')
  .replace("connect-src 'none'", "connect-src 'self'")
  .replace('<head>', '<head><meta name="linkhub-visitor" content="v1">');
if (!html.includes("connect-src 'self'") || !html.includes('name="linkhub-visitor"')) throw new Error('缺失匹配的演练前端。');

const app = express();
app.disable('x-powered-by');
app.set('query parser', 'simple');
app.use((req, res, next) => {
  res.set({ 'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer',
    'X-Content-Type-Options':'nosniff', 'Permissions-Policy':'camera=(), microphone=(), geolocation=()' });
  if (req.path.startsWith('/api/') && req.headers['sec-fetch-site'] === 'cross-site') return err(res,403,'只允许同源访问。');
  next();
});
app.get(['/', '/index.html'], (_req,res) => { res.type('html').send(html); });
app.get('/api/health', (_req,res) => { res.json({ ok: true, reviewServer: true, visitor: 1, transport: 'sharecode-v2',
  storage: 'memory', modes: { feishu: 'mock', dingtalk: 'mock' } }); });
app.use('/api', express.json({ limit: '116kb', inflate: false }));
let created = 0;
let creating = 0;
setInterval(() => { created = 0; }, 60_000).unref();

app.use('/api', async (req: AuthedRequest, res, next) => {
  try {
    const access = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '')?.[1] || '';
    const path = req.path;
    const data = req.body ?? {};
    const post = req.method === 'POST';
    const get = req.method === 'GET';
    if (!get && !req.is('application/json')) return err(res,415,'请使用 JSON 请求。');
    const bytes = Number(req.headers['content-length']) || Buffer.byteLength(JSON.stringify(data));
    if (bytes > 16384 && !/^\/messages\/(?:compose|[\w-]+\/reply)$/.test(path)) return err(res,413,'请求过长。');
    const full = () => err(res,429,'本次体验已达容量上限，请重新开始演练。');
    if (path === '/experience' && post) {
      prune();
      if (access) {
        const active = rooms.get(access);
        if (!active) return err(res,410,'本次体验已结束。');
        active.touch();
        res.json({ok:true, access}); return;
      }
      if (created >= 40 || rooms.size + creating >= maxRooms) return err(res,429,'当前体验人数较多，请稍后再试。');
      created++; creating++;
      try {
        const visitor = new VisitorRoom();
        await visitor.seed();
        const key = makeAccess();
        rooms.set(key,visitor);
        res.status(201).json({ok:true, access:key});
      } finally { creating--; }
      return;
    }
    if (!access) return err(res,401,'请从入口页重新打开演练。');
    if (path === '/partner' || path.startsWith('/partner/')) {
      const room = [...rooms.values()].find(x => x.invite?.key === access);
      const grant = room?.invite;
      if (!room || room.expired() || !grant || grant.expires <= Date.now()) return err(res,410,'邀请已结束，请让工作台重新邀请。');
      if (get && path === '/partner') {
        res.json({ok:true, ...room.peerView(grant.contact, grant.member, Number(req.query.after)), expires:grant.expires});
        return;
      }
      if (post && path === '/partner') {
        if (!room.allowWrite(bytes)) return full();
        const result = await room.receive(grant.contact, grant.member, data.text, data.requestId);
        if (!result) return err(res,400,'请输入 1 至 500 字的测试消息。');
        res.status(201).json({ok:true, duplicate:result.duplicate}); return;
      }
      if (get && /^\/partner\/files\/[a-f0-9-]{36}$/.test(path)) {
        const file = room.file(grant.contact, path.split('/').pop()!);
        if (!file) return err(res,404,'未找到该会话的测试附件。');
        res.set('Content-Disposition',attachmentDisposition(file.name)).type('application/octet-stream').send(file.bytes);
        return;
      }
      return err(res,403,'该邀请仅限一个会话。');
    }
    const room = rooms.get(access);
    if (!room || room.expired()) return err(res,401,'演练已结束，请刷新重新开始。');
    if (path === '/experience/reset' && post) {
      rooms.delete(access); res.json({ok:true}); return;
    }
    if (path === '/experience/updates' && get) {
      res.json({ok:true, ...room.updates(Number(req.query.after) || 0),
        invite: room.invite && room.invite.expires > Date.now() ? {
          key: room.invite.contact.key, member: room.invite.member, expires: room.invite.expires } : null });
      return;
    }
    if (!get && !room.allowWrite(bytes)) return full();
    if (path === '/experience/invite' && post) {
      if (data.close === true) { room.invite = undefined; res.json({ok:true}); return; }
      const contact = practiceDirectoryEntry(data.contact);
      if (!contact?.members.includes(data.member)) return err(res,400,'请从通讯录选择联系人或群成员。');
      const grant = room.invite = { key:makeAccess(), contact, member:data.member as string, expires:Date.now() + INVITE_LIFETIME };
      res.status(201).json({ok:true, invitation:grant.key, expires:grant.expires}); return;
    }
    if (path === '/messages/practice' && post) {
      const contact = practiceDirectoryEntry(data.contact || data.platform);
      if (!contact || contact.platform !== data.platform) return err(res,400,'请选择演练会话。');
      const result = await room.receive(contact, data.member ?? contact.members[0], data.text, data.requestId);
      if (!result) return err(res,400,'请核对发言人、内容和请求编号。');
      res.status(201).json({ok:true, data:result}); return;
    }
    if (!routeAllowed(req.method,path)) return err(res,403,'此入口只提供独立的三平台演练。');
    if (data.identity || data.notify || data.dingtalkRecipient || data.mailAccount) return err(res,400,'演练不使用真实身份或外部通知。');
    if (path === '/messages/compose' || path.endsWith('/forward')) {
      const contact = visitorTarget(data.platform, data.conversationId);
      if (!contact) return err(res,400,'请选择演练通讯录中的会话。');
      data.conversationType = contact.kind; data.conversationTitle = contact.title;
    }
    if (typeof data.text === 'string' && data.text.length > 2000) return err(res,400,'消息不能超过 2000 字。');
    let attachments: OutboundAttachment[] = [];
    if (data.attachments && (path === '/messages/compose' || path.endsWith('/reply'))) {
      try {
        attachments = normalizeAttachments(data.attachments);
        if (attachments.length > 1 || attachments.some(a => a.size > MAX_FILE || !/\.txt$/i.test(a.name)
          || a.mimeType !== 'text/plain' || new TextDecoder('utf8',{fatal:true}).decode(Buffer.from(a.contentBase64,'base64')).includes('\x00'))) throw new Error();
      } catch { return err(res,400,'联机体验每次仅支持一个不超过 64 KB 的 UTF-8 测试文本（.txt）。'); }
      const json = res.json.bind(res);
      res.json = body => {
        if (body?.ok && body.message?.traceId && res.statusCode === 202) room.rememberFiles(body.message,attachments,path.endsWith('/reply'));
        return json(body);
      };
    }
    req.user = { id:room.id, username:'visitor', displayName:'工作台', createdAt:new Date(room.created).toISOString() };
    room.api(req,res,next);
  } catch (e) { next(e); }
});
app.use((_req,res) => err(res,404,'该地址不可用。'));
const handleError: ErrorRequestHandler = (e,_req,res,_next) => {
  if (res.headersSent) { res.end(); return; }
  const code = e.status === 413 ? 413 : e.status === 400 ? 400 : 500;
  err(res,code,code === 413 ? '内容过大，请选择小型测试附件。' : '操作未完成，请重试。');
};
app.use(handleError);
const port = Number(process.env.PORT || '3088');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请指定有效的 PORT。');
const server = app.listen(port, process.env.LINKHUB_BIND === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
  () => console.log('[LinkHub] 三平台访客版就绪，端口 ' + port + '，外部平台与云模型已停用。'));
// Docker 直接运行 node，进程作为 PID 1 时也应处理平台的停止请求。
function shutdown() {
  rooms.clear();
  server.close(() => process.exit(0));
  setTimeout(() => server.closeAllConnections(), 2000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
