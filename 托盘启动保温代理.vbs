Option Explicit
Dim fso, sh, root, ps, script
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
If LCase(fso.GetFileName(WScript.ScriptFullName)) = "tray-launch.vbs" Then
  root = fso.GetParentFolderName(root)
End If
script = fso.BuildPath(root, "scripts\tray.ps1")
If Not fso.FileExists(script) Then
  MsgBox "Missing scripts\tray.ps1. Extract the complete package first.", vbCritical, "Keep Mi Warm"
  WScript.Quit 1
End If
' Keep the path out of Run's environment expansion, including literal %NAME% folders.
sh.CurrentDirectory = root
ps = fso.BuildPath(fso.GetSpecialFolder(0), "System32\WindowsPowerShell\v1.0\powershell.exe")
sh.Run """" & ps & """ -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File .\scripts\tray.ps1", 0, False
