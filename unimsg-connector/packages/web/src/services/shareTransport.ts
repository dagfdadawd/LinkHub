/** 只给联机演练使用。分享码由宿主页提供，访客身份仍由独立的请求头验证。 */
export function sharedApiPath(path: string, page: string): string {
  const entry = new URL(page);
  const endpoint = new URL(path, entry.origin);
  if (!['https:', 'http:'].includes(entry.protocol) || endpoint.origin !== entry.origin ||
      endpoint.username || endpoint.password || !endpoint.pathname.startsWith('/api/')) {
    throw new Error('联机演练只允许访问作品自己的接口。');
  }
  // 只转发作品准入参数。after、limit、q 等原有查询项保留，页面的其他参数和邀请片段不参与。
  const code = entry.searchParams.get('sharecode');
  endpoint.searchParams.delete('sharecode');
  if (code) endpoint.searchParams.set('sharecode', code);
  return endpoint.pathname + endpoint.search;
}

export function invitationUrl(page:string, invitation:string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(invitation)) throw new Error('邀请格式无效，请重新生成。');
  const link = new URL(page);
  const code = link.searchParams.get('sharecode');
  link.search = '';
  if (code) link.searchParams.set('sharecode', code);
  link.hash = '/partner/' + invitation;
  return link.toString();
}

/** 同源 Cookie 由浏览器管理，不读取、硬编码或拼接平台 Cookie。禁止携带分享码跟随跳转。 */
export async function shareFetch(path: string, init: RequestInit = {}, binary = false): Promise<Response> {
  const endpoint = sharedApiPath(path, window.location.href);
  const response = await fetch(endpoint, {
    ...init, mode:'same-origin', credentials:'same-origin', redirect:'error',
    cache:'no-store', referrerPolicy:'no-referrer',
  });
  const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (mime === 'application/json' || mime.endsWith('+json') ||
      (binary && response.ok && mime === 'application/octet-stream')) return response;
  // 网关可能以 200 或 403 返回 HTML。拒绝把拦截页面当作文件下载，也不向访客展示 HTML。
  await response.body?.cancel().catch(() => {});
  const error = '联机服务未返回有效数据，请用含 sharecode 的完整作品链接重新打开，或检查网站是否已部署联机版。';
  return new Response(JSON.stringify({ok:false,error}),{
    status:response.status===403?403:502,headers:{'Content-Type':'application/json'},
  });
}
