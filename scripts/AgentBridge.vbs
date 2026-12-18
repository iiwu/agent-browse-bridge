' agent-bridge: start the hub supervisor hidden at logon. One binary, two roles: no arguments = supervisor, which
' spawns itself with --hub. Works from <install>\AgentBridge.vbs (Release zip / install.ps1, exe at the root) or
' <checkout>\scripts\AgentBridge.vbs (exe under scripts\).
' Installed copy: %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\AgentBridge.vbs
Set sh = CreateObject("WScript.Shell")
' Paths come from this script's own location, so the checkout can live anywhere: the installed copy in Startup is a
' copy of this file placed next to a `agent-bridge-root.txt` that holds the checkout path (see README).
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
rootFile = fso.BuildPath(here, "agent-bridge-root.txt")
If fso.FileExists(rootFile) Then
  root = Trim(fso.OpenTextFile(rootFile).ReadLine) ' first line only: VBScript Trim() keeps line breaks
Else
  ' No root file. Release layout: this copy sits next to the exe at the install root -> root = here.
  ' Git checkout: this copy is <checkout>\scripts\ (exe next to it, page\ and config one level up) -> root = parent.
  If fso.FileExists(fso.BuildPath(here, "agent-bridge.exe")) And LCase(fso.GetFileName(here)) <> "scripts" Then
    root = here
  Else
    root = fso.GetParentFolderName(here)
  End If
End If
sh.CurrentDirectory = root
sup = root & "\agent-bridge.exe"
If Not fso.FileExists(sup) Then sup = root & "\scripts\agent-bridge.exe"
If fso.FileExists(sup) Then
  ' Which hub the supervisor guards: it reads `hub-cmd.txt` next to the exe; without it (or empty) it spawns
  ' ITSELF with --hub.
  cmd = Chr(34) & sup & Chr(34) & " --foreground"
  sh.Run cmd, 0, False
Else
  sh.Popup "agent-bridge.exe not found under " & root & ". Run install.ps1 again.", 0, "agent-bridge", 16
End If
' Edge: the hub drives hark/muse in the user's Edge through the browse extension; without Edge nothing works. Start
' it if it is not running (no arguments = the user's own startup setting, session restore included). Already
' running: msedge.exe just opens the startup page in the existing instance, so check the process list first (the
' browser process is the one msedge.exe without "--type=" on its command line; its parent is not 0 once started).
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
If wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name = 'msedge.exe' AND NOT CommandLine LIKE '%--type=%'").Count = 0 Then
  sh.Run """C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe""", 1, False
End If

' Helium (the second browser, also through the browse extension). Optional: set HELIUM_EXE to its chrome.exe, or put the
' path in `helium-exe.txt` next to this script; skipped when neither is present or it is already running ("Helium" in the
' command line tells it from a Google Chrome; WQL LIKE has no backslashes: \ is its escape).
helium = ""
helium = sh.Environment("PROCESS")("HELIUM_EXE")
heliumFile = fso.BuildPath(here, "helium-exe.txt")
If helium = "" And fso.FileExists(heliumFile) Then helium = Trim(fso.OpenTextFile(heliumFile).ReadLine)
If helium <> "" And fso.FileExists(helium) Then
  If wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name = 'chrome.exe' AND CommandLine LIKE '%Helium%' AND NOT CommandLine LIKE '%--type=%'").Count = 0 Then
    sh.Run """" & helium & """", 1, False
  End If
End If
