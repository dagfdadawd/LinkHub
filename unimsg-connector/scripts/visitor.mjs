// 访客版成品只包含经核验的前端、联机进程和启动文件，不复制工作区。
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const root = fileURLToPath(new URL('../',import.meta.url));
const dest = resolve(root, process.env.LINKHUB_VISITOR_OUT || 'dist/visitor');
const require = createRequire(join(root,'desktop/package.json'));
const { buildSync } = require('esbuild');
const publicDir = join(dest,'public');
if (existsSync(dest) && readdirSync(dest).some(n => !['public','package.json','server.cjs','Dockerfile'].includes(n))) throw new Error('请指定独立的成品目录。');
if (existsSync(publicDir) && readdirSync(publicDir).some(n => n !== 'index.html')) throw new Error('public 目录中含有无关文件。');
mkdirSync(publicDir,{recursive:true});
execFileSync(process.execPath,[join(root,'scripts/review.mjs')], { stdio:'inherit',
  env:{...process.env, LINKHUB_REVIEW_OUT:publicDir}, windowsHide:true });
const banner = [
  "const __IMPORT_META_URL__=require('node:url').pathToFileURL(__filename).href;",
  "for(const k of Object.keys(process.env)){if(/^(DINGTALK_|DWS_|WECHAT_|FEISHU_|MAIL_|LLM_|OPENAI_|OCR_|AUTH_|VITE_|LINKHUB_(?!BIND$)|DATA_|SERVER_|API_TOKEN|USERS_FILE|DOTENV_)/i.test(k)) delete process.env[k]}",
  "Object.assign(process.env,{LINKHUB_VISITOR:'1',LINKHUB_SKIP_ENV_FILE:'true',NODE_ENV:'production',STORAGE:'memory',DATA_FILE:'none',LLM_PROVIDER:'mock',OCR_PROVIDER:'mock',WECHAT_MODE:'mock',FEISHU_MODE:'mock',DINGTALK_MODE:'mock',MAIL_MODE:'mock',MAIL_ENABLED:'false',LINKHUB_DESKTOP_ASSIST:'off',AUTH_REGISTRATION:'closed',AUTH_REQUIRE_LOGIN:'true'})"
].join('\n')+';';
buildSync({ absWorkingDir:root,entryPoints:['packages/server/src/visitor.ts'],outfile:join(dest,'server.cjs'),
  bundle:true,platform:'node',format:'cjs',target:'node22',external:['bufferutil','utf-8-validate'],
  define:{'import.meta.url':'__IMPORT_META_URL__'}, banner:{js:banner},charset:'utf8',minify:true,legalComments:'inline' });
const index = readFileSync(join(publicDir,'index.html'),'utf8');
if(!index.includes("connect-src 'none'"))throw new Error('静态页面必须禁用网络请求。');
const pkg={name:'linkhub-visitor',private:true,version:'1.2.1',engines:{node:'>=22.13'},scripts:{start:'node server.cjs'}};
writeFileSync(join(dest,'package.json'),JSON.stringify(pkg,null,2)+'\n');
writeFileSync(join(dest,'Dockerfile'),[
 'FROM node:22-alpine', 'WORKDIR /app','COPY server.cjs package.json ./','COPY public/index.html ./public/index.html',
 'ENV PORT=8080 LINKHUB_BIND=0.0.0.0','USER node','EXPOSE 8080',
 'HEALTHCHECK --interval=20s --timeout=4s CMD node -e "fetch(\'http://127.0.0.1:\'+process.env.PORT+\'/api/health\').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"',
 'CMD ["node","server.cjs"]',''
].join('\n'));
console.log('访客版项目已生成：',dest);
