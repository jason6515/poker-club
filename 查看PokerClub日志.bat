@echo off
chcp 65001 >nul
title PokerClub 实时日志
powershell -NoExit -Command "$dir = $env:LOCALAPPDATA + '\PokerClub\data\logs'; if (-not (Test-Path $dir)) { Write-Host ('日志目录不存在: ' + $dir); exit }; $f = (Get-ChildItem $dir -Filter server-*.log | Sort-Object LastWriteTime | Select-Object -Last 1).FullName; if (-not $f) { Write-Host '暂无日志文件，程序启动后会自动生成'; exit }; Write-Host ('实时跟踪日志: ' + $f); Write-Host '（此窗口关闭不影响主程序运行；按 Ctrl+C 停止跟随）'; Get-Content -Path $f -Wait -Tail 50"
