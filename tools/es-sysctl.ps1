<#
.SYNOPSIS
    把 Docker Desktop（WSL2）里的 vm.max_map_count 调到 Elasticsearch 要求的 262144。
    RAGFlow 的 ES 容器启动时会校验这个值，而它在虚拟机重启后不保留。

.DESCRIPTION
    幂等：先读当前值，已经 >= 目标值就打印一行跳过，不会重复执行。
    只读检查用 -Check；预演用 -WhatIf。

.EXAMPLE
    .\es-sysctl.ps1 -Check
    .\es-sysctl.ps1
    .\es-sysctl.ps1 -Target 262144
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [int]$Target = 262144,
    [switch]$Check
)

$ErrorActionPreference = 'Stop'

function Find-Docker {
    $cmd = Get-Command docker -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @(
        'path\Docker\Docker\resources\bin\docker.exe',
        'path\Docker\resources\bin\docker.exe'
    )
    foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { return $c } }
    throw ' 找不到 docker CLI（既不在 PATH，也不在常见安装路径）'
}

$docker = Find-Docker
Write-Host "docker: $docker"

# 容器内读当前值（busybox 的 sysctl；用 --pid=host + nsenter 才是 VM 的命名空间）
$readCmd = @(
    'run', '--rm', '--privileged', '--pid=host', 'alpine:3.20',
    'nsenter', '-t', '1', '-m', '-u', '-n', '-i', '-p',
    'sysctl', '-n', 'vm.max_map_count'
)
$current = & $docker @readCmd 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Host "读取失败（Docker 引擎可能没起）：`n$current" -ForegroundColor Yellow
    exit 1
}
$current = ($current | Out-String).Trim()
Write-Host "当前 vm.max_map_count = $current（目标 $Target）"

if ([int]$current -ge $Target) {
    Write-Host '已经满足要求，无需操作。' -ForegroundColor Green
    exit 0
}

if ($Check) {
    Write-Host '需要调高（未执行）。去掉 -Check 再跑一次即可。' -ForegroundColor Yellow
    exit 2
}

$setCmd = @(
    'run', '--rm', '--privileged', '--pid=host', 'alpine:3.20',
    'nsenter', '-t', '1', '-m', '-u', '-n', '-i', '-p',
    'sysctl', '-w', "vm.max_map_count=$Target"
)

if ($PSCmdlet.ShouldProcess("Docker VM", "sysctl -w vm.max_map_count=$Target")) {
    & $docker @setCmd
    if ($LASTEXITCODE -ne 0) { Write-Host '设置失败，见上面的 stderr。' -ForegroundColor Red; exit 1 }
    $after = (& $docker @readCmd 2>&1 | Out-String).Trim()
    Write-Host "设置后 vm.max_map_count = $after" -ForegroundColor Green
    if ([int]$after -lt $Target) {
        Write-Host '⚠ 读回来的值仍低于目标：检查是否 Docker Desktop 刚重启过。' -ForegroundColor Yellow
        exit 3
    }
}

Write-Host @'

提示：这个值在 Docker Desktop 重启后会丢。两种持久化办法：
  1. 把本脚本挂到「登录/开机」计划任务（本次不做，避免擅自改系统计划任务）；
  2. 在 %USERPROFILE%\.wslconfig 里给 WSL2 加内核参数（需 WSL 版本支持，且要 wsl --shutdown 生效）。
'@
