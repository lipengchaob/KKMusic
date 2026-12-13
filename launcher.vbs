' KKMusic 静默启动器：清除 ELECTRON_RUN_AS_NODE 并隐藏命令行窗口
Set ws = CreateObject("WScript.Shell")
ws.Environment("PROCESS")("ELECTRON_RUN_AS_NODE") = ""
appDir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
exePath = appDir & "\node_modules\electron\dist\electron.exe"
ws.CurrentDirectory = appDir
ws.Run """" & exePath & """ ." , 0, False
