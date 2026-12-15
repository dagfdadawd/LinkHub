#!/usr/bin/env node
/**
 * LinkHub 桌面版构建脚本（Windows 便携 App）。
 *
 * 产物：desktop/dist/LinkHub/（双击 LinkHub.exe 即用）+ desktop/dist/LinkHub-<ver>-win-x64.zip
 *
 * 流程：
 *   1) web 构建：Vite 产出同源前端，启动时由本机服务提供单次临时凭证
 *   2) server 打包：esbuild 把 packages/server 打成单文件 server/server.cjs（内含 express/ws/dingtalk-stream/飞书 SDK）
 *   3) Electron 运行时：从 npmmirror 镜像下载 win32-x64 版（缓存在 desktop/.cache，不进仓库）
 *   4) 组装：electron 运行时 + resources/app（主进程/服务/前端/配置模板），electron.exe 改名 LinkHub.exe
 *   5) 品牌化：resedit 写入图标与版本信息（纯 JS，无需 rcedit 外部工具）
 *   6) 打包 zip
 *
 * 用法（在 unimsg-connector/ 下）：pnpm app:build
 *   node desktop/scripts/build.mjs [--skip-web] [--skip-zip] [--zip-only]
 * 环境变量：ELECTRON_VERSION（默认 45.5.0，内置 Node 24.22，满足 server 的 node:sqlite 依赖）、ELECTRON_MIRROR（默认 npmmirror）
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// build.mjs 是 ESM：需要 require 的地方（esbuild / resedit 是 CJS 包）走 createRequire
const require = createRequire(import.meta.url);

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const unimsgRoot = path.resolve(desktopRoot, '..');
const repoRoot = path.resolve(unimsgRoot, '..');
const distRoot = path.resolve(desktopRoot, process.env.LINKHUB_DESKTOP_OUT_DIR || 'dist');
const appDir = path.join(distRoot, 'app');
const runtimeDir = path.join(distRoot, 'LinkHub');
const cacheDir = path.join(desktopRoot, '.cache');
const electronVersion = (process.env.ELECTRON_VERSION || '45.5.0').trim();
const electronPlatform = 'win32-x64';

/** 下载脚本：独立 node 进程执行，避免大文件下载阻塞构建主流程 */
const DOWNLOAD_SCRIPT = `
const fs = require('node:fs');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
(async () => {
  const [url, out] = process.argv.slice(1);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(out + '.part'));
  fs.renameSync(out + '.part', out);
  console.log('downloaded', fs.statSync(out).size, 'bytes ->', out);
})().catch((e) => { console.error('download failed:', e.message); process.exit(1); });
`;

const args = new Set(process.argv.slice(2));
const skipWeb = args.has('--skip-web');
const skipZip = args.has('--skip-zip');
const zipOnly = args.has('--zip-only');
/** 轻量版：不打包 Electron（避开 Windows 11 智能应用控制对未签名 exe 的拦截），
 *  改为 已签名 node.exe + Edge/Chrome App 模式窗口，效果接近桌面 App 且可直接运行。 */
const liteMode = args.has('--lite');

function log(step, msg) {
  console.log(`[desktop] ${step} ${msg}`);
}
function fail(msg) {
  console.error(`[desktop] ✖ ${msg}`);
  process.exit(1);
}
function rmrf(target) {
  if (!fs.existsSync(target)) return;
  const base = fs.realpathSync(distRoot);
  const actual = fs.realpathSync(target);
  const rel = path.relative(base,actual);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || fs.lstatSync(target).isSymbolicLink() ||
      !['app', 'LinkHub', 'LinkHub-Lite', path.join('LinkHub','resources','app')].includes(rel))
    fail('输出目录不符合桌面构建布局，请换到一个独立空目录。');
  fs.rmSync(actual, { recursive: true, force: true });
}
function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

/**
 * 选择「能生成 zip」的工具。
 *
 * 历史坑：这里以前直接 `execFileSync('tar', ['-a','-cf', ...])`，默认 PATH 里的 tar 是
 * bsdtar（Windows System32 / macOS）时没问题；但 Git Bash / MSYS / 某些 CI 里排在前面的是
 * **GNU tar**，它不支持 zip 格式，`-a` 会按后缀猜格式并失败（exit 128），
 * 于是「打包」这一步在能构建的机器上莫名失败。这里显式探测，并给 Windows 兜底。
 */
function isBsdTar(bin) {
  if (!bin) return false;
  try {
    return /bsdtar/i.test(execFileSync(bin, ['--version'], { encoding: 'utf8' }));
  } catch {
    return false;
  }
}

function resolveZipTool() {
  if (isBsdTar('tar')) return { bin: 'tar', kind: 'tar' };
  const probe = spawnSync('zip', ['-v'], { stdio: 'ignore' });
  if (probe.status === 0) return { bin: 'zip', kind: 'zip' };
  return null;
}

/** 压缩 <cwd>/<entry> 为真正的 zip；找不到工具时给出可执行的报错而不是隐晦的 exit 128 */
function createZip(outZip, cwd, entry) {
  if (fs.existsSync(outZip)) fs.rmSync(outZip);
  if (process.platform === 'win32') {
    // Windows bsdtar may store localized filenames in the system code page.
    const source = path.join(cwd, entry).replaceAll("'", "''");
    const destination = outZip.replaceAll("'", "''");
    const ps = `$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory('${source}', '${destination}', [IO.Compression.CompressionLevel]::Optimal, $true, [Text.Encoding]::UTF8)`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
    return;
  }
  const tool = resolveZipTool();
  if (tool?.kind === 'zip') {
    execFileSync(tool.bin, ['-r', '-q', outZip, entry], { cwd, stdio: 'inherit' });
    return;
  }
  if (tool?.kind === 'tar') {
    execFileSync(tool.bin, ['-a', '-cf', outZip, '-C', cwd, entry], { stdio: 'inherit' });
    return;
  }
  fail('找不到可用的 zip 工具：请安装 bsdtar 或 zip');
}
function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 0) 环境检查
// ---------------------------------------------------------------------------
if (process.platform !== 'win32' && !process.env.LINKHUB_ALLOW_CROSS_BUILD) {
  fail('当前脚本只针对 Windows 便携包；其它平台构建请设置 LINKHUB_ALLOW_CROSS_BUILD=1 并自行解决交叉打包');
}
if (!fs.existsSync(path.join(unimsgRoot, 'package.json'))) fail(`找不到 monorepo 根：${unimsgRoot}`);

const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8'));
const appVersion = desktopPkg.version || '1.0.0';


// ---------------------------------------------------------------------------
// 1) 前端构建（同源部署）
// ---------------------------------------------------------------------------
if (!zipOnly) {
  // 只清理本次要重建的子目录：让 Electron 版与轻量版可以共存于 dist/
  fs.mkdirSync(distRoot, { recursive: true });
  rmrf(appDir);
  fs.mkdirSync(appDir, { recursive: true });

  if (!skipWeb) {
    const webOut = path.join(appDir, 'web');
    const webCache = path.join(cacheDir, 'vite-cache');
    log('web', '构建桌面同源前端（运行时注入会话）…');
    const pnpm = process.env.LINKHUB_PNPM;
    const webDir = path.join(unimsgRoot, 'packages', 'web');
    const vite = path.join(webDir, 'node_modules', 'vite', 'bin', 'vite.js');
    const res = spawnSync(pnpm || process.execPath, pnpm ? ['--filter', '@unimsg/web', 'build'] : [vite, 'build'], {
      cwd: pnpm ? unimsgRoot : webDir,
      stdio: 'inherit',
      shell: Boolean(pnpm) && process.platform === 'win32',
      env: {
        ...process.env,
        VITE_API_BASE: '/',
        VITE_API_TOKEN: '',
        VITE_SESSION_ONLY: 'true',
        VITE_DESKTOP_LOCAL: 'true',
        VITE_REVIEW: 'false',
        WEB_OUT_DIR: webOut,
        WEB_CACHE_DIR: webCache,
      },
    });
    if (res.status !== 0) fail(`前端构建失败（exit=${res.status}）。请确认已在 unimsg-connector 下执行过 pnpm install`);
    if (!fs.existsSync(path.join(webOut, 'index.html'))) fail('前端构建产物缺少 index.html');
    const hasBootstrap = walkFiles(webOut).some(
      (f) => f.endsWith('.js') && fs.readFileSync(f, 'utf8').includes('linkhub-local-session'),
    );
    log('web', `完成：${walkFiles(webOut).length} 个文件`);
    if (!hasBootstrap) {
      fail('未找到桌面会话引导代码，请重新生成前端。');
    }
  } else {
    log('web', '跳过（--skip-web）');
  }

  // -------------------------------------------------------------------------
  // 2) server 单文件打包
  // -------------------------------------------------------------------------
  log('server', 'esbuild 打包 server 为单文件…');
  const esbuild = require('esbuild');
  const serverOut = path.join(appDir, 'server', 'server.cjs');
  esbuild.buildSync({
    absWorkingDir: unimsgRoot,
    entryPoints: [path.join(unimsgRoot, 'packages', 'server', 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    // 和服务端支持的最低 Node 主版本保持一致。
    target: 'node22',
    outfile: serverOut,
    external: ['bufferutil', 'utf-8-validate'],
    define: { 'import.meta.url': '__IMPORT_META_URL__' },
    banner: {
      js: "const __IMPORT_META_URL__ = require('node:url').pathToFileURL(__filename).href;",
    },
    logLevel: 'warning',
  });
  log('server', `完成：${(fs.statSync(serverOut).size / 1024 / 1024).toFixed(2)} MB`);

  // -------------------------------------------------------------------------
  // 3) 组装 resources/app
  // -------------------------------------------------------------------------
  log('app', '复制主进程 / 配置模板 / 图标…');
  const mainSrc = fs.readFileSync(path.join(desktopRoot, 'main.cjs'), 'utf8');
  fs.writeFileSync(path.join(appDir, 'main.cjs'), mainSrc, 'utf8');

  for (const asset of ['icon.ico', 'icon.png']) {
    const src = path.join(desktopRoot, 'assets', asset);
    if (!fs.existsSync(src)) fail(`缺少图标资源：${src}（先运行 pnpm desktop:icon 或 python desktop/scripts/make-icon.py）`);
  }
  fs.mkdirSync(path.join(appDir, 'assets'), { recursive: true });
  for (const asset of ['icon.ico', 'icon.png']) {
    fs.copyFileSync(path.join(desktopRoot, 'assets', asset), path.join(appDir, 'assets', asset));
  }

  fs.mkdirSync(path.join(appDir, 'config'), { recursive: true });
  // 首启留空，避免示例值覆盖用户在图形界面保存的配置或默认订阅所有群。
  const template = fs.readFileSync(path.join(unimsgRoot, '.env.example'), 'utf8')
    .replace(/^([A-Z][A-Z0-9_]*=)/gm, '# $1');
  fs.writeFileSync(path.join(appDir, 'config', '.env.example'), template, 'utf8');

  fs.mkdirSync(path.join(appDir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(unimsgRoot, 'scripts', 'desktop-assist.ps1'), path.join(appDir, 'scripts', 'desktop-assist.ps1'));
  const wechatDir = path.join('scripts', 'wechat-rpa');
  fs.mkdirSync(path.join(appDir, wechatDir), { recursive: true });
  fs.copyFileSync(path.join(unimsgRoot, wechatDir, 'rpa_bridge.py'), path.join(appDir, wechatDir, 'rpa_bridge.py'));

  // 可选：内置钉钉官方 CLI dws（个人版开箱即用；构建前先 `pnpm run fetch:dws`）。
  // dws.exe、运行时 DLL、skt.bin 一起分发。账号配置与下载清单留在构建机。
  const bundledDwsDir = process.env.LINKHUB_DWS_DIST || path.join(unimsgRoot, 'tools');
  const bundledDwsExe = path.join(bundledDwsDir, 'dws.exe');
  fs.mkdirSync(path.join(appDir, 'tools'), { recursive: true });
  if (fs.existsSync(bundledDwsExe)) {
    const payloadFiles = fs
      .readdirSync(bundledDwsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /^(?:dws\.exe|skt\.bin|[\w.-]+\.dll|LICENSE|NOTICE|dws-LICENSE\.txt|dws-NOTICE\.txt)$/i.test(e.name))
      .map((e) => e.name);
    for (const name of payloadFiles) {
      fs.copyFileSync(path.join(bundledDwsDir, name), path.join(appDir, 'tools', name));
    }
    log(
      'app',
      `内置 dws 运行时：tools/（${payloadFiles.length} 个文件，dws.exe ${(fs.statSync(bundledDwsExe).size / 1024 / 1024).toFixed(1)} MB）`,
    );
  } else {
    log('app', '提示：tools/dws.exe 不存在，未内置 dws；需要钉钉本人身份开箱即用时，构建前先运行 pnpm run fetch:dws');
  }

  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify(
      {
        name: 'linkhub-desktop-app',
        productName: 'LinkHub',
        version: appVersion,
        description: 'LinkHub 桌面版（多平台连接器与统一消息管理）',
        main: 'main.cjs',
      },
      null,
      2,
    ),
    'utf8',
  );

  // -------------------------------------------------------------------------
  // 3.5) 轻量版：跳过 Electron，组装「已签名 node.exe + App 模式浏览器」版本
  // -------------------------------------------------------------------------
  if (liteMode) {
    const liteDir = buildLite(appDir, appVersion);
    if (!skipZip) zipLite(liteDir, appVersion);
    printLiteSummary(liteDir, appVersion);
    process.exit(0);
  }

  // -------------------------------------------------------------------------
  // 4) Electron 运行时
  // -------------------------------------------------------------------------
  const zipName = `electron-v${electronVersion}-${electronPlatform}.zip`;
  const zipCache = path.join(cacheDir, 'electron', zipName);
  fs.mkdirSync(path.dirname(zipCache), { recursive: true });
  if (!fs.existsSync(zipCache) || fs.statSync(zipCache).size < 50 * 1024 * 1024) {
    log('electron', `下载运行时 v${electronVersion}（约 110MB，之后走本地缓存）…`);
    const mirrors = [
      process.env.ELECTRON_MIRROR,
      'https://cdn.npmmirror.com/binaries/electron',
      'https://npmmirror.com/mirrors/electron',
    ].filter(Boolean);
    let ok = false;
    for (const mirror of mirrors) {
      const url = `${mirror.replace(/\/+$/, '')}/v${electronVersion}/${zipName}`;
      try {
        log('electron', `尝试：${url}`);
        const dl = spawnSync(process.execPath, ['-e', DOWNLOAD_SCRIPT, url, zipCache], {
          stdio: 'inherit',
          env: process.env,
        });
        if (dl.status === 0 && fs.existsSync(zipCache) && fs.statSync(zipCache).size > 50 * 1024 * 1024) {
          ok = true;
          break;
        }
      } catch (e) {
        log('electron', `失败：${e instanceof Error ? e.message : e}`);
      }
    }
    if (!ok) fail('Electron 运行时下载失败：请检查网络，或设置 ELECTRON_MIRROR 指向可用镜像');
  } else {
    log('electron', `使用本地缓存 ${zipCache}`);
  }

  log('electron', '解压并组装运行时…');
  rmrf(runtimeDir);
  fs.mkdirSync(runtimeDir, { recursive: true });
  try {
    // Git Bash/MSYS 里 PATH 前排的 GNU tar 会把 `C:\...` 当远程主机（"Cannot connect to C:"），
    // 优先用 System32 的 bsdtar（同 resolveZipTool 的探测逻辑），失败再走 PowerShell 兜底。
    const winTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const tarBin =
      process.platform === 'win32' && fs.existsSync(winTar) && isBsdTar(winTar) ? winTar : 'tar';
    execFileSync(tarBin, ['-xf', zipCache, '-C', runtimeDir], { stdio: 'inherit' });
  } catch {
    // 兜底：Windows PowerShell 解压（老系统没有 bsdtar 时）
    execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipCache}' -DestinationPath '${runtimeDir}' -Force`],
      { stdio: 'inherit' },
    );
  }
  for (const must of ['electron.exe', 'resources']) {
    if (!fs.existsSync(path.join(runtimeDir, must))) fail(`Electron 运行时不完整：缺少 ${must}`);
  }

  const resourcesApp = path.join(runtimeDir, 'resources', 'app');
  rmrf(resourcesApp);
  copyDir(appDir, resourcesApp);
  const defaultApp = path.join(runtimeDir, 'resources', 'default_app.asar');
  if (fs.existsSync(defaultApp)) fs.rmSync(defaultApp); // 用不到，去掉避免混淆

  // -------------------------------------------------------------------------
  // 5) 品牌化：改 exe 名 + 图标 + 版本信息
  // -------------------------------------------------------------------------
  log('brand', '写入图标与版本信息（resedit）…');
  const oldExe = path.join(runtimeDir, 'electron.exe');
  const newExe = path.join(runtimeDir, 'LinkHub.exe');
  const ResEdit = require('resedit');
  const exeBuf = fs.readFileSync(oldExe);
  const exe = ResEdit.NtExecutable.from(exeBuf);
  const res = ResEdit.NtExecutableResource.from(exe);
  const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(desktopRoot, 'assets', 'icon.ico')));
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    1,
    1033,
    ico.icons.map((i) => i.data),
  );
  const versionInfoList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (versionInfoList.length > 0) {
    const vi = versionInfoList[0];
    const [maj = 1, min = 0, pat = 0] = appVersion.split('.').map((n) => Number(n) || 0);
    vi.setFileVersion(maj, min, pat, 0);
    vi.setProductVersion(maj, min, pat, 0);
    vi.setStringValues(
      { lang: 1033, codepage: 1200 },
      {
        ProductName: 'LinkHub',
        FileDescription: 'LinkHub · 统一消息中心',
        CompanyName: 'LinkHub',
        LegalCopyright: 'LinkHub',
        InternalName: 'LinkHub',
        OriginalFilename: 'LinkHub.exe',
        FileVersion: appVersion,
        ProductVersion: appVersion,
      },
    );
    vi.outputToResourceEntries(res.entries);
  }
  res.outputResource(exe);
  fs.writeFileSync(newExe, Buffer.from(exe.generate()));
  fs.rmSync(oldExe);

  // -------------------------------------------------------------------------
  // 6) 说明文件
  // -------------------------------------------------------------------------
  const readme = [
    'LinkHub 桌面版（Windows 便携包）',
    '================================',
    '',
    '启动：双击 LinkHub.exe',
    '  · 首次启动会在 %APPDATA%\\LinkHub\\ 自动创建配置与数据目录；',
    '  · 窗口关闭 = 退出 App（本地服务一并停止，不留后台进程）。',
    '',
    '配置：菜单「配置 → 打开配置文件（.env）」',
    `  · 配置文件：%APPDATA%\\LinkHub\\.env`,
    `  · 数据目录：%APPDATA%\\LinkHub\\data（消息/令牌/水位，重装不丢）`,
    `  · 日志文件：%APPDATA%\\LinkHub\\logs\\server.log`,
    '',
    '不填任何账号也能用：四通道自动模拟，可完整走通「接收 → 处理 → 回写 → 回流 → 回放」演示。',
    '接真实平台：打开「连接账号」，选择邮箱、钉钉、飞书或个人微信，按卡片指引操作。',
    '钉钉本人身份：包内已内置官方 dws CLI（tools/dws.exe，构建时通过 pnpm run fetch:dws 放入）；未内置时自动探测本机安装。',
    '飞书本人身份：桌面版固定使用 3901–3910 端口（LINKHUB_DESKTOP_PORTS 可覆盖），管理员只需在飞书开放平台',
    '「安全设置 → 重定向 URL」一次性登记 http://localhost:3901/api/feishu/oauth/callback ~ 3910 这一组，',
    '全公司所有员工机器通用（localhost 是每台机器各自的地址，不需要逐机登记）；授权报 20029 时页面会显示本次真实回调地址。',
    '',
    '本地服务只监听 127.0.0.1，按启动会话生成随机令牌。真实通道和模型按配置处理数据。',
    '本包不含任何真实凭据；升级时直接替换程序目录即可，%APPDATA%\\LinkHub 配置与数据保留。',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(runtimeDir, 'README.txt'), readme, 'utf8');

  log('app', `组装完成：${runtimeDir}`);
}

// ---------------------------------------------------------------------------
// 7) 打 zip
// ---------------------------------------------------------------------------
if (!skipZip) {
  const zipOut = path.join(distRoot, `LinkHub-${appVersion}-win-x64.zip`);
  if (fs.existsSync(zipOut)) fs.rmSync(zipOut);
  log('zip', '压缩便携包（约 100MB，压缩后 80–100MB）…');
  createZip(zipOut, distRoot, 'LinkHub');
  const size = fs.statSync(zipOut).size;
  const sha = crypto.createHash('sha256').update(fs.readFileSync(zipOut)).digest('hex');
  log('zip', `完成：${zipOut}`);
  log('zip', `大小：${(size / 1024 / 1024).toFixed(1)} MB`);
  log('zip', `SHA256：${sha}`);
}

log('done', '构建结束');
console.log('');
console.log('  双击运行：' + path.join(runtimeDir, 'LinkHub.exe'));
console.log('  便携 zip ：' + path.join(distRoot, `LinkHub-${appVersion}-win-x64.zip`));
console.log('  用户配置 ：%APPDATA%\\LinkHub\\.env');
console.log('');


// ===========================================================================
// 轻量版（--lite）：已签名 node.exe + Edge/Chrome App 模式
// 适用：Windows 11 开启「智能应用控制」拦截未签名 exe 的机器（Electron 官方二进制无签名）。
// ===========================================================================

function liteReadme(version) {
  return [
    'LinkHub 统一消息中心　决赛版 ' + version,
    '',
    '在 64 位 Windows 10 或 11 上完整解压，双击「启动 LinkHub.vbs」。如果系统未安装 VBScript，使用 Start-LinkHub.cmd。',
    '程序使用内置 Node.js 启动本机服务，在 Edge 或 Chrome 中打开独立窗口。关闭窗口后本机服务随之停止。',
    '',
    '1. 快速体验',
    '在收件箱点「体验三平台演练」。勾选两条参考消息并点「放入草稿」，转待办后编辑回复。',
    '可选测试附件。回复后点更多操作，标记完成，查看消息全程记录。演练消息不会发给外部账号。',
    '',
    '2. 使用已登录的客户端',
    '点「桌面会话」，选择已登录的微信、飞书或钉钉。选中文本后点浮窗读取，核对预览再收录。',
    '回复请在原客户端核对目标，点浮窗粘贴，自己点击客户端发送。回到 LinkHub 确认后显示为本人确认。',
    '桌面助手只处理可复制文字，会替换剪贴板。不能把手动确认当作平台回执。',
    '',
    '3. 使用接口',
    '在「连接账号」配置平台并按提示重新打开。飞书的用户权限和群聊、钉钉的本人授权分别设置。',
    '钉钉本人身份需要 dws、所在组织允许 CLI 及本人登录。若 tools 中未提供，请使用本机安装的官方 dws。',
    '桌面版优先监听 127.0.0.1 的 3901 端口，占用时按顺序选到 3910。飞书回调必须在开发者后台精确登记。',
    '',
    '数据与配置只使用 %APPDATA%\\LinkHub-Finals，和原版分开。请勿把该目录发送给其他人。',
    '连接真实平台或模型后，相关数据将按所选服务处理。本包未内置任何参赛人员的账号或平台密钥。',
    '',
  ].join('\\r\\n');
}

function buildLite(appDirPath, version) {
  const liteRoot = path.join(distRoot, 'LinkHub-Lite');
  rmrf(liteRoot);
  fs.mkdirSync(liteRoot, { recursive: true });
  log('lite', '组装轻量版（node.exe + App 模式浏览器）…');

  const nodeSrc = process.env.LINKHUB_NODE_EXE || process.execPath;
  if (!/^node(\.exe)?$/i.test(path.basename(nodeSrc))) {
    fail(`当前构建进程不是 node：${nodeSrc}（可设置 LINKHUB_NODE_EXE 指向 node.exe）`);
  }
  const runtimeLite = path.join(liteRoot, 'runtime');
  fs.mkdirSync(runtimeLite, { recursive: true });
  fs.copyFileSync(nodeSrc, path.join(runtimeLite, 'node.exe'));
  const nodeLicense = process.env.LINKHUB_NODE_LICENSE || path.join(path.dirname(nodeSrc), 'LICENSE');
  if (fs.existsSync(nodeLicense)) fs.copyFileSync(nodeLicense, path.join(runtimeLite, 'LICENSE.txt'));
  log('lite', `内置运行时：${nodeSrc}（${(fs.statSync(path.join(runtimeLite, 'node.exe')).size / 1024 / 1024).toFixed(0)} MB，已签名）`);

  const liteParts = ['server', 'web', 'config', 'scripts'];
  if (fs.existsSync(path.join(appDirPath, 'tools'))) liteParts.push('tools');
  for (const part of liteParts) {
    copyDir(path.join(appDirPath, part), path.join(liteRoot, part));
  }
  fs.mkdirSync(path.join(liteRoot, 'assets'), { recursive: true });
  fs.copyFileSync(path.join(desktopRoot, 'assets', 'icon.ico'), path.join(liteRoot, 'assets', 'icon.ico'));

  const launcherSrc = fs.readFileSync(path.join(desktopRoot, 'launcher', 'launcher.ps1'), 'utf8');
  const launcherText = '\uFEFF' + launcherSrc.replace(/^\uFEFF/, '');
  fs.mkdirSync(path.join(liteRoot, 'launcher'), { recursive: true });
  fs.writeFileSync(path.join(liteRoot, 'launcher', 'launcher.ps1'), launcherText, 'utf8');
  fs.copyFileSync(path.join(desktopRoot, 'launcher', '启动 LinkHub.vbs'), path.join(liteRoot, '启动 LinkHub.vbs'));
  fs.writeFileSync(path.join(liteRoot, 'Start-LinkHub.cmd'),
    '@echo off\r\npowershell.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0launcher\\launcher.ps1"\r\nif errorlevel 1 pause\r\n','ascii');
  fs.writeFileSync(path.join(liteRoot, 'README.txt'), liteReadme(version), 'utf8');

  log('lite', `完成：${liteRoot}`);
  return liteRoot;
}

function zipLite(liteRoot, version) {
  const zipOut = path.join(distRoot, `LinkHub-Lite-${version}-win-x64.zip`);
  if (fs.existsSync(zipOut)) fs.rmSync(zipOut);
  log('zip', '压缩轻量包…');
  createZip(zipOut, distRoot, path.basename(liteRoot));
  const size = fs.statSync(zipOut).size;
  const sha = crypto.createHash('sha256').update(fs.readFileSync(zipOut)).digest('hex');
  log('zip', `完成：${zipOut}`);
  log('zip', `大小：${(size / 1024 / 1024).toFixed(1)} MB`);
  log('zip', `SHA256：${sha}`);
  return zipOut;
}

function printLiteSummary(liteRoot, version) {
  console.log('');
  console.log('  双击启动：' + path.join(liteRoot, '启动 LinkHub.vbs'));
  console.log('  轻量 zip ：' + path.join(distRoot, `LinkHub-Lite-${version}-win-x64.zip`));
  console.log('  用户配置 ：%APPDATA%\\LinkHub-Finals\\.env');
  console.log('');
}

