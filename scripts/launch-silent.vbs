' 無黑窗啟動 Session Mind（供 Windows 桌面／開始功能表捷徑呼叫）
Option Explicit

Dim shell, fso, scriptDir, nodeBin, launchJs, cmd, i
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)

If WScript.Arguments.Count >= 1 And Len(WScript.Arguments(0)) > 0 Then
  nodeBin = WScript.Arguments(0)
Else
  nodeBin = "node"
End If

If WScript.Arguments.Count >= 2 And Len(WScript.Arguments(1)) > 0 Then
  launchJs = WScript.Arguments(1)
Else
  launchJs = fso.BuildPath(fso.GetParentFolderName(scriptDir), "launch.js")
End If

cmd = """" & nodeBin & """ """ & launchJs & """"
For i = 2 To WScript.Arguments.Count - 1
  cmd = cmd & " """ & WScript.Arguments(i) & """"
Next

shell.Run cmd, 0, False
