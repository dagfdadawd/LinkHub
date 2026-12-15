// 同一套收件箱和回放组件编译为无服务器的单文件演练。
// 不加载用户的 .env，不把用户数据、账户或令牌复制到成品中。
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const web = join(root, 'packages/web');
const require = createRequire(join(root, 'desktop/package.json'));
const { buildSync } = require('esbuild');
const out = resolve(root, process.env.LINKHUB_REVIEW_OUT || 'dist/review');
mkdirSync(out, {recursive:true});
const temp = join(root, 'node_modules/.tmp');
mkdirSync(temp,{recursive:true});
const dir = mkdtempSync(join(temp,'review-'));
const result = spawnSync(process.execPath, [join(web,'node_modules/vite/bin/vite.js'), 'build'], {
  cwd:web, stdio:'inherit', windowsHide:true,
  env:{ ...process.env, VITE_REVIEW:'true',VITE_API_BASE:'', VITE_API_TOKEN:'', VITE_SESSION_ONLY:'true', WEB_OUT_DIR:dir },
});
if(result.status!==0) throw new Error('评审页构建失败');
const load = name => readFileSync(join(dir,name),'utf8');
let html = load('review.html');
const icon='data:image/svg+xml;base64,'+Buffer.from(load('favicon.svg')).toString('base64');
const entry = html.match(/src="\/(assets\/review-.*?\.js)"/)[1];
const css = load(html.match(/href="\/(assets\/review-.*?\.css)"/)[1]);
const output = buildSync({entryPoints:[join(dir,entry)],platform:'browser',charset:'utf8',format:'iife',
  bundle:true, minify:true, legalComments:'inline', write:false, target:'es2022'});
let js = output.outputFiles[0].text.replaceAll('/favicon.svg',icon).replace(/<\/script/gi,'<\\/script');
js=js.replace(/\r\n/g,'\n');
const hash = createHash('sha256').update(js).digest('base64');
html=html.replaceAll('/favicon.svg',icon)
  .replace(/<script type="module"[^>]*><\/script>/g,'')
  .replace(/<link rel="(?:stylesheet|modulepreload)"[^>]*>/g,'')
  .replace("script-src 'self'", "script-src 'sha256-"+hash+"'")
  .replace('</head>', () => '<style>'+css+'</style></head>')
  .replace('</body>', () => '<script>'+js+'</script></body>');
if (!html.includes("connect-src 'none'") || /<script[^>]+src=|linkhub-desktop-[a-f\d]{18,}|(?:sk|cli)_[\w-]{20,}/i.test(html)) {
  throw new Error('演练页不满足独立和隔离条件');
}
const dest = join(out, 'index.html');
if (existsSync(dest) && !readFileSync(dest,'utf8').includes('LinkHub · 三平台收件箱演练')) throw new Error('请使用独立的空目录');
writeFileSync(dest,html,'utf8');
console.log('单文件演练已生成，浏览器无需服务器即可打开：',dest);
