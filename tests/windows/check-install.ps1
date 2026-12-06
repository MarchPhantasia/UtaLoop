param(
  [string]$OutputDirectory = (Join-Path $PSScriptRoot '..\..\dist\windows')
)

$ErrorActionPreference = 'Stop'
$Project = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
$Version = (Get-Content -Raw -LiteralPath (Join-Path $Project 'windows\version.txt')).Trim()
$InstallKey = 'HKCU:\Software\UtaLoop\Desktop'
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\UtaLoop.Desktop'
$TestRoot = Join-Path $env:RUNNER_TEMP ('utaloop-test-' + [Guid]::NewGuid().ToString('N'))
$Setup = Join-Path $OutputDirectory "UtaLoop-$Version-Setup-x64.exe"
$Fast = Join-Path $OutputDirectory "UtaLoop-$Version-Update-x64.exe"
$Marker = 'utaloop-desktop-runtime.txt'
$BaseURL = 'http://127.0.0.1:38596'
$BaselineHashes = [ordered]@{
  '0.1.5' = 'abaad622d7c2847f1412e1176d1e7d9a10181335345f212b59dd7e27a72c226c'
  '0.1.6' = '1dfa80cdd8dae1e1b71031ab56986611a32722720cfc293063aef33f0daeffce'
  '0.1.11' = '704825d57a8130aacdcae31d7b969c375ef4fdcc8a130aa876f6f398f6694f59'
}

if ((Test-Path $InstallKey) -or (Test-Path $UninstallKey)) {
  throw 'Run the installation checks in an isolated Windows account without UtaLoop installed.'
}
New-Item -ItemType Directory -Path $TestRoot | Out-Null
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class UtaLoopWindows {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")]
  public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
}
'@

function Invoke-Installer($Package, $Directory, [int]$Expected = 0) {
  $Options = if ($Directory) { "/S /D=$Directory" } else { '/S' }
  $Timer = [Diagnostics.Stopwatch]::StartNew()
  $Process = Start-Process -FilePath $Package -ArgumentList $Options -Wait -PassThru
  $Timer.Stop()
  if ($Process.ExitCode -ne $Expected) {
    throw "$([IO.Path]::GetFileName($Package)) exited $($Process.ExitCode) instead of $Expected."
  }
  return [Math]::Round($Timer.Elapsed.TotalSeconds, 2)
}

function Assert-Installed($Directory, $Expected) {
  $InstallLocation = (Get-ItemProperty -LiteralPath $InstallKey).InstallLocation
  $DisplayVersion = (Get-ItemProperty -LiteralPath $UninstallKey).DisplayVersion
  $Executable = Get-Item -LiteralPath (Join-Path $Directory 'app\UtaLoop.exe')
  $ProductVersion = $Executable.VersionInfo.ProductVersion
  $FileVersion = $Executable.VersionInfo.FileVersion
  $RecordedVersion = Get-Content -Raw -LiteralPath (Join-Path $Directory 'app\utaloop-desktop-release.txt')
  if ($InstallLocation -ne $Directory -or $DisplayVersion -ne $Expected -or $ProductVersion -ne $Expected -or
      $FileVersion -ne "$Expected.0" -or $RecordedVersion -ne $Expected) {
    throw "Installed versions disagree: expected $Expected, product $ProductVersion, file $FileVersion, registry $DisplayVersion, marker $RecordedVersion."
  }
  if (!(Test-Path -LiteralPath (Join-Path $Directory 'app\runtime\node\node.exe')) -or
      !(Test-Path -LiteralPath (Join-Path $Directory 'app\runtime\python\site-packages\unidic_lite\dicdir\sys.dic'))) {
    throw 'The installed runtime is incomplete.'
  }
}

function Uninstall-TestApp($Directory) {
  $null = Invoke-Installer (Join-Path $Directory 'Uninstall UtaLoop.exe') ''
  if ((Test-Path $InstallKey) -or (Test-Path $UninstallKey)) { throw 'Test uninstall did not clear registration.' }
}

function Test-Desktop($Directory, $Data, $Mode) {
  $env:UTALOOP_DESKTOP_DATA_DIRECTORY = $Data
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-address=127.0.0.1 --remote-debugging-port=38597'
  $Executable = Join-Path $Directory 'app\UtaLoop.exe'
  $Application = Start-Process -FilePath $Executable -WorkingDirectory (Split-Path -Parent $Executable) -PassThru
  try {
    node (Join-Path $PSScriptRoot 'check-desktop.cjs') $Mode $Version
    if ($LASTEXITCODE -ne 0) { throw "The installed WebView2 failed the $Mode test." }
    if ($Mode -eq 'verify') {
      $Window = [IntPtr]::Zero
      for ($n = 0; $n -lt 40 -and $Window -eq [IntPtr]::Zero; $n++) {
        $Window = [UtaLoopWindows]::FindWindow([NullString]::Value, '检查 UtaLoop 更新')
        if ($Window -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 250 }
      }
      [uint32]$Owner = 0
      if ($Window -eq [IntPtr]::Zero) { throw 'The Windows update dialog did not open after clicking the settings row.' }
      [void][UtaLoopWindows]::GetWindowThreadProcessId($Window, [ref]$Owner)
      if ($Owner -ne $Application.Id) { throw 'The updater dialog did not belong to the installed app.' }
      [void][UtaLoopWindows]::PostMessage($Window, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)
      $Health = Invoke-RestMethod "$BaseURL/api/health" -TimeoutSec 5
      if (!($Health.languages | Where-Object { $_.code -eq 'ja' -and $_.ready })) { throw 'The bundled Japanese dictionary was not ready.' }
      $Music = Invoke-RestMethod "$BaseURL/music/account" -Method Post -ContentType 'application/json' -Headers @{ Origin = $BaseURL } -Body '{}' -TimeoutSec 5
      if (!($Music.PSObject.Properties.Match('data').Count) -or $null -ne $Music.data) { throw 'The installed music bridge did not respond.' }
      Write-Output "::notice title=Windows app verification::Version $Version is shown in settings and the native update dialog opens."
    }
  } finally {
    $Application.Refresh()
    if (!$Application.HasExited) {
      for ($n = 0; $n -lt 10 -and !$Application.HasExited; $n++) {
        [void]$Application.CloseMainWindow()
        if ($Application.WaitForExit(1000)) { break }
      }
      if (!$Application.HasExited) { Stop-Process -Id $Application.Id -Force }
    }
    $Application.Dispose()
    Remove-Item Env:UTALOOP_DESKTOP_DATA_DIRECTORY,Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ErrorAction SilentlyContinue
  }
}

# Fresh installs need the full installer. The fast installer must leave them untouched.
$Fresh = Join-Path $TestRoot 'fresh'
$null = Invoke-Installer $Fast '' 1
if (Test-Path $InstallKey) { throw 'The fast installer registered an empty installation.' }
$null = Invoke-Installer $Setup $Fresh
Assert-Installed $Fresh $Version
$RuntimeId = Get-Content -Raw -LiteralPath (Join-Path $Fresh "app\$Marker")
if ($RuntimeId -cnotmatch '^[a-f0-9]{64}$') { throw 'Missing runtime compatibility identifier.' }
Uninstall-TestApp $Fresh

$NodeTest = Join-Path $TestRoot 'session.cjs'
@'
const assert = require('node:assert/strict');
const path = require('node:path');
const [service, vault, action] = process.argv.slice(2);
const session = require(path.resolve(service)).sessionStore(vault);
const key = Buffer.alloc(32, 17).toString('base64url');
const cookie = 'MUSIC_U=synthetic-installer-test';
if (action === 'seed') session.save(key, cookie, Date.now() + 86400000, '30d');
else assert.equal(session.load(key)?.cookie, cookie);
'@ | Set-Content -Encoding utf8 -LiteralPath $NodeTest

foreach ($Older in $BaselineHashes.Keys) {
  $Name = "UtaLoop-$Older-Setup-x64.exe"
  $Baseline = Join-Path $TestRoot $Name
  $Url = "https://github.com/MarchPhantasia/UtaLoop/releases/download/utaloop-v$Older/$Name"
  curl.exe --fail --silent --show-error --location --retry 2 --max-time 180 --output $Baseline $Url
  if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $Baseline).Hash -ne $BaselineHashes[$Older]) {
    throw "Could not verify the released $Older installer."
  }

  $Directory = Join-Path $TestRoot "install-$Older"
  $Data = Join-Path $TestRoot "data-$Older"
  $null = Invoke-Installer $Baseline $Directory
  Assert-Installed $Directory $Older
  if ((Get-Content -Raw -LiteralPath (Join-Path $Directory "app\$Marker")) -ne $RuntimeId) {
    throw "The shipped runtime for $Older was different. Reassess fast-update eligibility before publishing."
  }
  $AudioCache = Join-Path $Directory 'cache\audio'
  New-Item -ItemType Directory -Force $AudioCache | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $AudioCache 'upgrade-fixture.wav') -Value 'synthetic test cache'
  Set-Content -NoNewline -LiteralPath (Join-Path $Directory 'app\runtime\reuse-probe.txt') -Value 'kept by directory rename'
  $Vault = Join-Path $Data 'private\sessions'
  $Service = Join-Path $Directory 'app\services\netease\session-store.cjs'
  $Node = Join-Path $Directory 'app\runtime\node\node.exe'
  & $Node $NodeTest $Service $Vault 'seed'
  if ($LASTEXITCODE -ne 0) { throw 'Could not write the synthetic encrypted session.' }
  $SessionHash = (Get-FileHash -LiteralPath (Get-ChildItem -LiteralPath $Vault -Filter '*.session').FullName).Hash
  if ($Older -eq '0.1.11') { Test-Desktop $Directory $Data 'seed' }

  if ($Older -eq '0.1.6') {
    # Simulate an interrupted fast update after the old runtime directory has moved.
    Move-Item -LiteralPath (Join-Path $Directory 'app') -Destination (Join-Path $Directory 'app.previous')
    $Pending = Join-Path $Directory 'app.pending'
    New-Item -ItemType Directory -Path $Pending | Out-Null
    Set-Content -NoNewline -LiteralPath (Join-Path $Pending 'utaloop-desktop-release.txt') -Value $Version
    New-Item -ItemType File -Path (Join-Path $Pending 'utaloop-desktop-transfer.txt') | Out-Null
    Move-Item -LiteralPath (Join-Path $Directory 'app.previous\runtime') -Destination (Join-Path $Pending 'runtime')
  }

  $Elapsed = Invoke-Installer $Fast ''
  Assert-Installed $Directory $Version
  if (!(Test-Path -LiteralPath (Join-Path $Directory 'app\runtime\reuse-probe.txt'))) { throw "The fast update did not reuse $Older's runtime." }
  if (!(Test-Path -LiteralPath (Join-Path $AudioCache 'upgrade-fixture.wav'))) { throw 'An existing audio cache file was lost.' }
  if ((Get-FileHash -LiteralPath (Get-ChildItem -LiteralPath $Vault -Filter '*.session').FullName).Hash -ne $SessionHash) {
    throw 'An existing encrypted session changed during installation.'
  }
  & $Node $NodeTest $Service $Vault 'verify'
  if ($LASTEXITCODE -ne 0) { throw 'The updated service could not open the saved session.' }
  Write-Output "::notice title=Windows fast upgrade::Updated $Older to $Version in $Elapsed seconds."
  if ($Older -eq '0.1.11') {
    Test-Desktop $Directory $Data 'verify'
    $FastElapsed = $Elapsed
  }
  Uninstall-TestApp $Directory
}

# The full package must cover an install whose runtime marker does not match.
$Fallback = Join-Path $TestRoot 'full-upgrade'
$Baseline = Join-Path $TestRoot 'UtaLoop-0.1.11-Setup-x64.exe'
$null = Invoke-Installer $Baseline $Fallback
Set-Content -NoNewline -LiteralPath (Join-Path $Fallback "app\$Marker") -Value ('0' * 64)
$Cache = Join-Path $Fallback 'cache\audio'
New-Item -ItemType Directory -Force $Cache | Out-Null
Set-Content -NoNewline -LiteralPath (Join-Path $Cache 'fallback-fixture.wav') -Value 'keep on full upgrade'
$null = Invoke-Installer $Fast '' 1
Assert-Installed $Fallback '0.1.11'
$FullElapsed = Invoke-Installer $Setup ''
Assert-Installed $Fallback $Version
if (!(Test-Path -LiteralPath (Join-Path $Cache 'fallback-fixture.wav'))) { throw 'The full installer removed the audio cache.' }
Write-Output "::notice title=Windows installation time::0.1.11 to ${Version}: fast $FastElapsed s, full $FullElapsed s (installation only)."
$null = Invoke-Installer $Baseline '' 1
Assert-Installed $Fallback $Version
Uninstall-TestApp $Fallback

[ordered]@{
  version = $Version
  setup = Split-Path -Leaf $Setup
  update = Split-Path -Leaf $Fast
  runtimeId = $RuntimeId
} | ConvertTo-Json | Set-Content -Encoding utf8 -LiteralPath (Join-Path $OutputDirectory 'windows-update.json')
$ReleaseFiles = @($Setup, $Fast, (Join-Path $OutputDirectory 'windows-update.json'))
$ReleaseFiles | ForEach-Object {
  $Hash = (Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash.ToLowerInvariant()
  "$Hash  $(Split-Path -Leaf $_)"
} | Set-Content -Encoding ascii -LiteralPath (Join-Path $OutputDirectory 'SHA256SUMS.txt')
Write-Output 'Fresh installation, fast upgrades, interruption recovery, full upgrade fallback, and rollback prevention passed.'
