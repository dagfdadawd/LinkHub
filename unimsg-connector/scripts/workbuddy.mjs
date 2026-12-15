/** 从主应用构建可直接托管的单文件。只使用本地示例，不读 .env。 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../packages/web/node_modules/vite/dist/node/index.js';

const root = fileURLToPath(new URL('../packages/web/', import.meta.url));
const output = resolve(root, process.env.LINKHUB_WORKBUDDY_OUT || '../../dist/workbuddy');
const file = join(output, 'index.html');
const fingerprint = content => createHash('sha256').update(content).digest('base64');
const marker = '<meta name="linkhub-entry" content="main">';
function check() {
  const html = readFileSync(file, 'utf8');
  const scripts = Array.from(html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi), m => m[1]);
  if (readdirSync(output).length !== 1 || !html.includes(marker) ||
      !html.includes("connect-src 'none'") || scripts.length !== 2 ||
      scripts.some(js => !html.includes('sha256-' + fingerprint(js))) ||
      /<script[^>]+src=|dev-token|(?:sk|cli)_[\w-]{20,}/i.test(html) ||
      !['林老师','跨平台核对','待办到期提醒','自动回复','连接账号','新建发送'].every(word => html.includes(word))) {
    throw Error('请检查主应用入口、资源完整性和输出隔离。');
  }
  console.log('已验证 LinkHub 主界面', file, createHash('sha256').update(html).digest('hex'));
}
if (process.argv.includes('--check')) {
  check();
} else {
  mkdirSync(output, { recursive: true });
  if (readdirSync(output).some(name => name !== 'index.html' || !readFileSync(file,'utf8').includes(marker))) {
    throw Error('请选择独立的空目录，避免混入无关文件。');
  }
  const bundle = await build({
    root, publicDir: false, envFile: false, envPrefix: 'LINKHUB_PUBLIC_BUILD_', configFile: false,
    base: './', esbuild: { jsx: 'automatic' },
    resolve: { alias: { '@unimsg/shared': resolve(root,'../shared/src/index.ts') } },
    define: {
      __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
      'import.meta.env.VITE_WORKBUDDY_MAIN': '"true"',
      'import.meta.env.VITE_REVIEW': '"false"',
      'import.meta.env.VITE_API_BASE': '""',
      'import.meta.env.VITE_API_TOKEN': '""',
      'import.meta.env.VITE_SESSION_ONLY': '"true"',
    },
    build: {
      write: false, cssCodeSplit: false, chunkSizeWarningLimit: 3000,
      rollupOptions: {
        input: resolve(root, 'src/main.tsx'), output: { inlineDynamicImports: true },
        onwarn(w, log) { if (w.code !== 'MODULE_LEVEL_DIRECTIVE') log(w); },
      },
    },
  });
  const code = bundle.output.find(item => item.type === 'chunk');
  if (!code.facadeModuleId.endsWith('src/main.tsx') || Object.keys(code.modules).some(m => m.endsWith('/review.tsx'))) {
    throw Error('必须从完整主界面构建。');
  }
  const icon = 'data:image/svg+xml;base64,' + readFileSync(join(root,'public/favicon.svg')).toString('base64');
  const css = bundle.output.find(item => item.fileName.endsWith('.css')).source;
  const js = code.code.replaceAll('/favicon.svg',icon).replace(/<\/script/gi,'<\\/script');
  let html = readFileSync(join(root,'index.html'),'utf8').replaceAll('/favicon.svg',icon)
    .replace('</head>', () => '<style>'+css+'.channel-tabs{flex-wrap:wrap}</style></head>')
    .replace('<script type="module" src="/src/main.tsx"></script>', () => '<script type="module">'+js+'</script>')
    .replace(/\r\n?/g,'\n');
  const hashes = Array.from(html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi), m => "'sha256-"+fingerprint(m[1])+"'").join(' ');
  const policy = "default-src 'none'; script-src "+hashes+"; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src blob: data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
  html = html.replace('<meta charset="UTF-8" />', () => '<meta charset="UTF-8" />'+marker+'<meta http-equiv="Content-Security-Policy" content="'+policy+'">');
  writeFileSync(file,html);
  check();
}
