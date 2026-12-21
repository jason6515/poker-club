' PokerClub 卸载无窗启动器：把卸载脚本复制到 %TEMP% 再运行（避免脚本锁住安装目录）
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
tmp = sh.ExpandEnvironmentStrings("%TEMP%")
fso.CopyFile dir & "\uninstall.ps1", tmp & "\pokerclub-uninstall.ps1", True
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File """ & tmp & "\pokerclub-uninstall.ps1"" -InstallDir """ & dir & """", 0, False
