# dsh-session-compact 一键回滚（出问题时用）
# 做三件事：还原会话日志、从 patch 移除插件、提示重启。
# 用法: .\rollback-all.ps1 [-SessionId <id>]
param([string]$SessionId = '7a8a2b18-349a-4b01-889b-6036d8b742a5')

$ErrorActionPreference = 'Continue'
Write-Host '=== dsh-session-compact 一键回滚 ===' -ForegroundColor Cyan

# --- 1. 还原会话日志 ---
$Root = 'C:\Users\Administrator\.dsh\sessions'
$orig = Get-ChildItem $Root -Recurse -Filter 'session.jsonl.zstd.orig-slim' -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match [regex]::Escape("session-$SessionId") } | Select-Object -First 1

if ($orig) {
    $live = $orig.FullName -replace '\.orig-slim$', ''
    Write-Host ("[1/3] restore session: {0}" -f $live)
    if (Test-Path $live) { Remove-Item $live -Force }
    Move-Item $orig.FullName $live -Force
    Write-Host ("      OK -> {0:N1} KB" -f ((Get-Item $live).Length / 1KB))
} else {
    Write-Host '[1/3] no .orig-slim for this session (never slimmed), skip'
}

# --- 2. 从 patch 移除插件 ---
$Patch = 'C:\Users\Administrator\.dsh\profiles\web\cordis.patch.yml'
if (Test-Path $Patch) {
    $text = Get-Content $Patch -Raw -Encoding UTF8
    if ($text -match 'dsh-session-compact') {
        $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
        Copy-Item $Patch "E:\DSH记忆库\backup\cordis.patch.yml.rollback-$ts" -Force
        $lines = $text -split "`n"
        $out = @()
        $skip = 0
        foreach ($l in $lines) {
            if ($l -match 'dsh-session-compact') { $skip = 4; continue }
            if ($skip -gt 0) { $skip = $skip - 1; continue }
            $out += $l
        }
        Set-Content $Patch -Value ($out -join "`n") -Encoding UTF8
        Write-Host '[2/3] removed dsh-session-compact from patch (backup saved)'
    } else {
        Write-Host '[2/3] patch has no dsh-session-compact, skip'
    }
}

# --- 3. 提示重启 ---
Write-Host ''
Write-Host '[3/3] restart DSH to apply the patch:'
Write-Host '      close the DSH window/process, then start dsh web again'
Write-Host ''
Write-Host 'last resort: E:\DSH记忆库\backup\session-backup-*.zstd (41 MB originals)'
