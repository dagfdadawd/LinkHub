param([int]$Port = 3001)
# One-command end-to-end: start server -> wait for /api/health -> run smoke.py -> stop server.
# Usage: pnpm e2e
#        powershell -ExecutionPolicy Bypass -File scripts\e2e.ps1 [-Port 3101]
# NOTE: kept ASCII-only so Windows PowerShell 5.1 parses it correctly (no encoding issues).

$ErrorActionPreference = "Stop"
# smoke.py 输出 UTF-8 中文；PowerShell 5.1 默认按 GBK 解码会乱码，这里统一成 UTF-8
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$env:PYTHONIOENCODING = "utf-8"
$root = Split-Path -Parent $PSScriptRoot
$base = "http://127.0.0.1:$Port"
$log = Join-Path $root "scripts\e2e-server.log"
$err = "$log.err"

Write-Host "[e2e] root: $root"
Set-Location $root

# Windows may expose both HTTPS_PROXY and https_proxy; Start-Process rejects the duplicate
# case-insensitive keys. Normalize proxy vars (localhost tests do not need a proxy anyway).
foreach ($n in @('http_proxy','https_proxy','all_proxy','no_proxy')) {
  try { Remove-Item "Env:$n" -ErrorAction SilentlyContinue } catch {}
}

$existing = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "[e2e] port $Port is already in use. Close it or use -Port <other>." -ForegroundColor Yellow
  exit 1
}

$python = if (Get-Command python -ErrorAction SilentlyContinue) { "python" } else { "python3" }

Write-Host "[e2e] starting server on port $Port (forced mock mode, isolated from real .env credentials) ..."
$env:SERVER_PORT = "$Port"
# 注意：Windows 上把环境变量设成空字符串等于【删除】它，dotenv 会再读回 .env 里的 DATA_DIR，
# 所以这里用独立临时目录（而不是空串）隔离消息快照/水位，e2e 结束一并清理。
# NOTE: this file is kept ASCII-only (Windows PowerShell 5.1 reads it as ANSI).
# GetTempPath() can return an empty string (TMP/TEMP cleared) and some managed
# machines have a %TEMP% that exists but is not writable, so fall back to repo .tmp.
# Override the location explicitly with LINKHUB_E2E_DATA if needed.
function New-E2eDataDir {
  $name = "linkhub-e2e-" + [guid]::NewGuid().ToString("N")
  $candidates = @()
  if ($env:LINKHUB_E2E_DATA) { $candidates += $env:LINKHUB_E2E_DATA }
  $tmp = [System.IO.Path]::GetTempPath()
  if (-not [string]::IsNullOrWhiteSpace($tmp)) { $candidates += $tmp }
  $candidates += (Join-Path $root ".tmp")
  foreach ($dir in $candidates) {
    $full = Join-Path $dir $name
    try {
      New-Item -ItemType Directory -Path $full -Force -ErrorAction Stop | Out-Null
      return $full
    } catch {
      Write-Host "[e2e] cannot create temp dir under $dir, trying next candidate" -ForegroundColor Yellow
    }
  }
  throw "[e2e] no writable temp dir found; set LINKHUB_E2E_DATA to a writable path"
}
$e2eData = New-E2eDataDir
$env:DATA_DIR = $e2eData
$env:DATA_FILE = "none"
$env:STORAGE = "memory"
$env:USERS_FILE = Join-Path $e2eData "users.json"
$env:FEISHU_USER_STATE_FILE = Join-Path $e2eData "feishu-user-receive.json"
$env:FEISHU_USER_TOKEN_FILE = Join-Path $e2eData "feishu-user-token.json"
$env:LINKHUB_SKIP_ENV_FILE = "true"
# Keep all platform traffic and enrichment in mock mode.
$env:FEISHU_MODE = "mock"
$env:DINGTALK_MODE = "mock"
$env:WECHAT_MODE = "mock"
$env:MAIL_MODE = "mock"
$env:LLM_PROVIDER = "mock"
$env:OCR_PROVIDER = "mock"
$env:DINGTALK_STREAM = "false"
$env:MAIL_ENABLED = "false"
$env:SERVER_HOST = "127.0.0.1"
$env:AUTH_REQUIRE_LOGIN = "false"
$env:NODE_ENV = "test"
# 入口令牌也固定，避免用户改了 .env 的 API_TOKEN 后 smoke.py 401
$env:API_TOKEN = "dev-token"
$env:LINKHUB_API_TOKEN = "dev-token"
$proc = Start-Process -FilePath "node.exe" `
  -ArgumentList "--import", "tsx", "src/index.ts" `
  -WorkingDirectory (Join-Path $root "packages\server") -PassThru -WindowStyle Hidden `
  -RedirectStandardOutput $log -RedirectStandardError $err

function Stop-Server {
  if ($proc -and -not $proc.HasExited) {
    Stop-Process -InputObject $proc -Force -ErrorAction SilentlyContinue
    $null = $proc.WaitForExit(5000)
  }
  # 清理本轮 e2e 的独立数据目录（消息快照 / 水位文件），保证下一轮可复现
  if ($e2eData) {
    $resolvedData = Resolve-Path -LiteralPath $e2eData -ErrorAction SilentlyContinue
    if ($resolvedData -and $resolvedData.ProviderPath -eq [System.IO.Path]::GetFullPath($e2eData) -and
        (Split-Path -Leaf $resolvedData.ProviderPath) -match '^linkhub-e2e-[a-f0-9]{32}$') {
      Remove-Item -LiteralPath $resolvedData.ProviderPath -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

$ready = $false
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $r = Invoke-RestMethod "$base/api/health" -TimeoutSec 2
    if ($r.ok) { $ready = $true; break }
  } catch {}
}

if (-not $ready) {
  Write-Host "[e2e] server not ready within 20s. Log:" -ForegroundColor Red
  if (Test-Path $log) { Get-Content -LiteralPath $log -Encoding UTF8 -Tail 20 }
  if (Test-Path $err) { Get-Content -LiteralPath $err -Encoding UTF8 -Tail 20 }
  Stop-Server
  exit 1
}

Write-Host "[e2e] server ready, running smoke ..." -ForegroundColor Cyan
& $python "scripts\smoke.py" $base
$code = $LASTEXITCODE

Write-Host "[e2e] stopping server ..."
Stop-Server

if ($code -eq 0) {
  Write-Host "[e2e] PASS" -ForegroundColor Green
} else {
  Write-Host "[e2e] FAIL (exit $code)" -ForegroundColor Red
}
exit $code
