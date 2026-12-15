param([int]$Port=3088, [switch]$Offline)
$ErrorActionPreference='Stop'
if($Port -lt 1024 -or $Port -gt 65535) {throw "请指定 1024 至 65535 的端口。"}
Set-Location -LiteralPath $PSScriptRoot
$folder=Join-Path $PSScriptRoot 'review-secrets'
[void][IO.Directory]::CreateDirectory($folder)
$file=Join-Path $folder 'reviewer.txt'
if(!(Test-Path -LiteralPath $file)) {
  $data=New-Object byte[] 16
  $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
  try{$rng.GetBytes($data)}finally{$rng.Dispose()}
  [IO.File]::WriteAllText($file,[BitConverter]::ToString($data).Replace('-','').ToLowerInvariant(),[Text.Encoding]::ASCII)
}
$env:REVIEW_PORT=[string]$Port
$build=if($Offline){'--no-build'}else{'--build'}
docker compose -f compose.review.yml up $build --wait --wait-timeout 180
if ($LASTEXITCODE -ne 0) {throw '评审环境启动失败，请检查 Docker 状态、镜像与端口。'}
Write-Output "已启动 http://127.0.0.1:$Port 。评审用户名 reviewer，独立密码保存在 review-secrets/reviewer.txt。请通过私密渠道交付。"
