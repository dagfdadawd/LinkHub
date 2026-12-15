import { afterEach, expect, it, vi } from 'vitest';
import { sharedApiPath, invitationUrl, shareFetch } from './shareTransport';

const host='https://example.test/?sharecode=DEMO%2BID&channel=private#/inbox/case-feishu';
afterEach(()=>vi.unstubAllGlobals());

it('作品分享码只转给同源 API，原有筛选、游标和搜索参数保留',()=>{
  const path=sharedApiPath('/api/messages?q=中文&limit=24&after=7&sharecode=OLD',host);
  const query=new URL(path,host).searchParams;
  expect(query.getAll('sharecode')).toEqual(['DEMO+ID']);
  expect(query.get('q')).toBe('中文');
  expect(query.get('after')).toBe('7');
  expect(query.get('limit')).toBe('24');
  expect(query.has('channel')).toBe(false);
  expect(path).not.toContain('#');
  expect(sharedApiPath('/api/experience','http://127.0.0.1:3001/')).toBe('/api/experience');
});
it('拒绝向外部站点发送联机请求',()=>{
  for (const path of ['https://other.test/api/partner','//other.test/api/experience','/index.html','/api/../server.cjs'])
    expect(()=>sharedApiPath(path,host)).toThrow();
});
it('新邀请保留分享码，临时角色只在片段中',()=>{
  const invite='x'.repeat(43),url=new URL(invitationUrl(host,invite));
  expect([...url.searchParams.keys()]).toEqual(['sharecode']);
  expect(url.hash).toBe('#/partner/'+invite);
  expect(url.search).not.toContain(invite);
});
it('网关的 HTML 403 可读提示不包含原页面内容，禁止重定向，浏览器管理同源 Cookie',async()=>{
  const fake=vi.fn().mockResolvedValue(new Response('<html>无效页面</html>',{status:403,headers:{'content-type':'text/html'}}));
  vi.stubGlobal('fetch',fake);
  const res=await shareFetch('/api/experience',{method:'POST',credentials:'omit'});
  expect(fake.mock.calls[0][1]).toMatchObject({mode:'same-origin',credentials:'same-origin',redirect:'error'});
  expect(res.status).toBe(403);
  const msg=(await res.json()).error;
  expect(msg).toContain('sharecode');
  expect(msg).not.toContain('无效页面');
});
