#define AppName "Patmail Desktop Manager"
#ifndef AppVersion
#define AppVersion "0.2.0"
#endif
#ifndef PackageDir
#define PackageDir "..\dist\package"
#endif

[Setup]
#ifdef IsolatedSmoke
AppId=PatmailDesktopManager.IsolatedSmoke
#else
AppId={{A1C945F0-EA4A-4986-A2ED-36BFC8C8F920}
#endif
AppName={#AppName}
AppVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Patmail Desktop Manager
DefaultGroupName={#AppName}
UsePreviousAppDir=yes
UsePreviousGroup=yes
UsePreviousTasks=yes
OutputDir=..\dist\installer
#ifdef IsolatedSmoke
OutputBaseFilename=PatmailDesktopManager-IsolatedSmoke
#else
OutputBaseFilename=PatmailDesktopManager-Setup-x64
#endif
SetupIconFile=patmail.ico
Compression=lzma2/fast
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
WizardStyle=modern
UninstallDisplayIcon={app}\PatmailDesktopManager.exe
; Seamless upgrade policy:
; - Close running GUI / stateless stdio Native Host cleanly.
; - Never ask Restart Manager to standalone-restart PatmailNativeHost.exe
;   (Chrome respawns it automatically on the next extension message).
CloseApplications=yes
CloseApplicationsFilter=PatmailDesktopManager.exe,PatmailNativeHost.exe
RestartApplications=no
; Prefer in-place replace; fall back to reboot replacement only if OS lock persists.
SetupLogging=yes

[Messages]
ApplicationsFound=以下 Patmail 组件正在运行，需要关闭以完成升级：%n%nChrome 浏览器和业务数据不受影响，扩展下次通信时会自动重新连接。
ApplicationsFound2=以下 Patmail 组件正在运行，需要关闭以完成升级。安装程序不会关闭您的 Chrome 浏览器或丢失扩展数据；升级完成后，扩展下次通信时会自动重新连接本地组件。
CloseApplications=&自动关闭上述组件并继续升级（推荐）
DontCloseApplications=&暂不关闭（可能无法覆盖被占用的文件）

[Files]
Source: "{#PackageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs restartreplace

[Tasks]
Name: "startmenu"; Description: "创建开始菜单快捷方式"; Flags: unchecked
Name: "desktopicon"; Description: "创建桌面快捷方式"; Flags: unchecked

[Icons]
Name: "{userprograms}\Patmail Desktop Manager"; Filename: "{app}\PatmailDesktopManager.exe"; Tasks: startmenu
Name: "{userdesktop}\Patmail Desktop Manager"; Filename: "{app}\PatmailDesktopManager.exe"; Tasks: desktopicon

#ifndef IsolatedSmoke
[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "PatmailDesktopManager"; Flags: uninsdeletevalue
#endif

[Run]
Filename: "{app}\PatmailDesktopManager.exe"; Description: "启动 Patmail 桌面管理中心"; Flags: postinstall nowait skipifsilent

[Code]
procedure StopProcessesInAppDir(const AppDir: String; const ForceKill: Boolean);
var
  Cmd, EscapedDir, KillFlag: String;
  ResultCode: Integer;
begin
  EscapedDir := AppDir;
  StringChangeEx(EscapedDir, '''', '''''', True);
  if ForceKill then
    KillFlag := ' | Stop-Process -Force -ErrorAction SilentlyContinue'
  else
    KillFlag := ' | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }';
  Cmd := '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' +
         '$prefix = ''' + EscapedDir + '\''; ' +
         'Get-Process -Name PatmailDesktopManager,PatmailNativeHost -ErrorAction SilentlyContinue | ' +
         'Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) }' +
         KillFlag + '"';
  Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Cmd, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function ProcessesInAppDirRunning(const AppDir: String): Boolean;
var
  Cmd, EscapedDir: String;
  ResultCode: Integer;
begin
  EscapedDir := AppDir;
  StringChangeEx(EscapedDir, '''', '''''', True);
  Cmd := '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' +
         '$prefix = ''' + EscapedDir + '\''; ' +
         '$procs = Get-Process -Name PatmailDesktopManager,PatmailNativeHost -ErrorAction SilentlyContinue | ' +
         'Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) }; ' +
         'if ($procs) { exit 1 } else { exit 0 }"';
  Result := Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Cmd, '', SW_HIDE, ewWaitUntilTerminated, ResultCode)
            and (ResultCode = 1);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  AppDir: String;
  Attempt: Integer;
begin
  Result := '';
#ifndef IsolatedSmoke
  AppDir := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  if DirExists(AppDir) and ProcessesInAppDirRunning(AppDir) then
  begin
    Log('Detected running Patmail processes under ' + AppDir + '; requesting graceful shutdown...');
    StopProcessesInAppDir(AppDir, False);
    for Attempt := 1 to 6 do
    begin
      Sleep(300);
      if not ProcessesInAppDirRunning(AppDir) then
        Break;
    end;
    if ProcessesInAppDirRunning(AppDir) then
    begin
      Log('Graceful shutdown timed out; stopping scoped Patmail processes under ' + AppDir);
      StopProcessesInAppDir(AppDir, True);
      for Attempt := 1 to 5 do
      begin
        Sleep(250);
        if not ProcessesInAppDirRunning(AppDir) then
          Break;
      end;
    end;
  end;
#endif
end;

function InitializeUninstall(): Boolean;
var
  AppDir: String;
begin
  Result := True;
#ifndef IsolatedSmoke
  AppDir := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  if DirExists(AppDir) and ProcessesInAppDirRunning(AppDir) then
  begin
    StopProcessesInAppDir(AppDir, False);
    Sleep(500);
    if ProcessesInAppDirRunning(AppDir) then
      StopProcessesInAppDir(AppDir, True);
    Sleep(300);
  end;
#endif
end;
