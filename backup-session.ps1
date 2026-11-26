# dsh-session-compact 活体保险：备份当前会话日志
# 用法: .\backup-session.ps1 [-SessionId <id>]
#   不传 SessionId = 备份最大的那个会话
param([string]$SessionId = '')

$Root = 'C:\Users\Administrator\.dsh\sessions'
$Bak  = 'E:\DSH记忆库\backup'
if (-not (Test-Path $Bak)) { New-Item -ItemType Directory -Path $Bak -Force | Out-Null }

if ($SessionId) {
    $files = Get-ChildItem $Root -Recurse -Filter 'session.jsonl.zstd' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -match [regex]::Escape("session-$SessionId") }
} else {
    $files = Get-ChildItem $Root -Recurse -Filter 'session.jsonl.zstd' -File -ErrorAction SilentlyContinue |
        Sort-Object Length -Descending | Select-Object -First 1
}

if (-not $files) { Write-Host '[FAIL] no session log found'; exit 1 }

foreach ($f in @($files)) {
    $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
    $out = Join-Path $Bak ("session-backup-$ts-" + $f.Directory.Name + '.zstd')
    Copy-Item $f.FullName $out -Force
    Write-Host ("[OK] backup: {0}  ({1:N1} KB)" -f $out, ((Get-Item $out).Length / 1KB))
}
exit 0
