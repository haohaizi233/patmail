#define AppName "Patmail Desktop Manager"
#ifndef AppVersion
#define AppVersion "0.1.0"
#endif
[Setup]
AppId={{A1C945F0-EA4A-4986-A2ED-36BFC8C8F920}
AppName={#AppName}
AppVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Patmail Desktop Manager
DefaultGroupName={#AppName}
OutputDir=..\dist\installer
OutputBaseFilename=PatmailDesktopManager-Setup-x64
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
WizardStyle=modern
UninstallDisplayIcon={app}\PatmailDesktopManager.exe
[Files]
Source: "..\dist\package\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\native_host\register.py"; DestDir: "{app}\tools"; Flags: ignoreversion
[Tasks]
Name: "startmenu"; Description: "Create a Start menu shortcut"; Flags: unchecked
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked
[Icons]
Name: "{userprograms}\Patmail Desktop Manager"; Filename: "{app}\PatmailDesktopManager.exe"; Tasks: startmenu
Name: "{userdesktop}\Patmail Desktop Manager"; Filename: "{app}\PatmailDesktopManager.exe"; Tasks: desktopicon
[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "PatmailDesktopManager"; Flags: uninsdeletevalue
[Run]
Filename: "{app}\PatmailDesktopManager.exe"; Description: "Launch Patmail Desktop Manager"; Flags: postinstall nowait skipifsilent
