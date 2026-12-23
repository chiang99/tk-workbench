# TK 工作台 · Windows 一键部署
# 用法：
#   powershell -ExecutionPolicy Bypass -File install.ps1
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Check
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Smoke

param(
  [switch]$Check,
  [switch]$Smoke,
  [switch]$SkipBrowser,
  [switch]$SkipSingbox
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { & "$env:SystemRoot\System32\chcp.com" 65001 | Out-Null } catch {}

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

Write-Host "工作目录: $root" -ForegroundColor DarkGray

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host "未找到 Node.js。请先安装 LTS 版本：https://nodejs.org/zh-cn/download" -ForegroundColor Red
  Write-Host "装完重开一个终端，再执行本脚本。" -ForegroundColor Yellow
  exit 1
}

$argsList = @('setup.mjs')
if ($Check) { $argsList += '--check' }
if ($Smoke) { $argsList += '--smoke' }
if ($SkipBrowser) { $argsList += '--skip-browser' }
if ($SkipSingbox) { $argsList += '--skip-singbox' }

& node @argsList
exit $LASTEXITCODE
