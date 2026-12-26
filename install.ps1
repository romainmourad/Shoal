# Install or update Shoal on Windows with one command (PowerShell):
#   irm https://raw.githubusercontent.com/romainmourad/Shoal/main/install.ps1 | iex
# Downloads the latest release from GitHub, quits Shoal if it is running, replaces the app
# and opens it again. Conversations, history and settings live in %APPDATA%\Shoal and are kept.
# The swap runs in a separate, independent window, so the command also works from a terminal or a Claude Code session inside Shoal.
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"   # Invoke-WebRequest is very slow with the progress bar on PowerShell 5
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = "romainmourad/Shoal"
function Say($m) { Write-Host "> $m" -ForegroundColor Green }
function Fail($m) { Write-Host "x $m" -ForegroundColor Red; throw $m }

# latest version: the GitHub API names the latest release
try { $rel = Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "Shoal" } }
catch { Fail "Could not reach GitHub." }
$Version = $rel.tag_name -replace '^v', ''
if ($Version -notmatch '^\d+\.\d+\.\d+$') { Fail "Could not find the latest version of Shoal." }
$Zip = "Shoal-$Version-win-x64.zip"
$asset = $rel.assets | Where-Object { $_.name -eq $Zip } | Select-Object -First 1
if (-not $asset) { Fail "$Zip is not in the latest release yet (it may still be building): try again in a few minutes." }

# where Shoal is (or goes): the running app, then SHOAL_APP_DIR, then the usual places
$running = @(Get-Process Shoal -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -ExpandProperty Path -Unique)
$candidates = @()
if ($running.Count) { $candidates += Split-Path $running[0] }
if ($env:SHOAL_APP_DIR) { $candidates += $env:SHOAL_APP_DIR }
$candidates += (Join-Path $HOME "Apps\Shoal\Shoal-win32-x64"), (Join-Path $env:LOCALAPPDATA "Programs\Shoal\Shoal-win32-x64")
$AppDir = $candidates | Where-Object { Test-Path (Join-Path $_ "Shoal.exe") } | Select-Object -First 1
$fresh = -not $AppDir
if ($fresh) { $AppDir = if ($env:SHOAL_APP_DIR) { $env:SHOAL_APP_DIR } else { Join-Path $env:LOCALAPPDATA "Programs\Shoal\Shoal-win32-x64" } }
$Exe = Join-Path $AppDir "Shoal.exe"

$Current = if (-not $fresh) { (Get-Item $Exe).VersionInfo.ProductVersion } else { "" }
if ($Current -and $Current -replace '\.0$', '' -eq $Version) {
  Say "Shoal $Version is already installed (latest version)."
  if (-not $running.Count) { Start-Process $Exe }
  return
}
if ($Current) { Say "Updating Shoal $Current -> $Version" } else { Say "Installing Shoal $Version" }

$Tmp = Join-Path $env:TEMP ("shoal-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $Tmp | Out-Null
Say "Downloading $Zip..."
try { Invoke-WebRequest $asset.browser_download_url -OutFile (Join-Path $Tmp $Zip) -UseBasicParsing } catch { Fail "Download failed." }
Expand-Archive (Join-Path $Tmp $Zip) (Join-Path $Tmp "out") -Force
$New = Join-Path $Tmp "out\Shoal-win32-x64"
if (-not (Test-Path (Join-Path $New "Shoal.exe"))) { Fail "Shoal.exe not found in $Zip." }

# the swap runs in its own window: quitting Shoal would otherwise end this command when it runs inside Shoal
$finish = @'
param($New, $AppDir, $Tmp, $Version, $Fresh)
$ErrorActionPreference = "Stop"
function Say($m) { Write-Host "> $m" -ForegroundColor Green }
$mine = { Get-Process Shoal -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($AppDir, [StringComparison]::OrdinalIgnoreCase) } }
if (& $mine) {
  Say "Quitting Shoal..."
  & $mine | ForEach-Object { if ($_.MainWindowHandle -ne 0) { [void]$_.CloseMainWindow() } }
  for ($i = 0; $i -lt 40 -and (& $mine); $i++) { Start-Sleep -Milliseconds 250 }
  & $mine | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
}
try {
  $parent = Split-Path $AppDir
  New-Item -ItemType Directory -Force -Path $parent | Out-Null
  $old = "$AppDir.old"
  if (Test-Path $old) { Remove-Item $old -Recurse -Force }
  if (Test-Path $AppDir) { Rename-Item $AppDir (Split-Path $old -Leaf) }
  Move-Item $New $AppDir
  if (Test-Path $old) { Remove-Item $old -Recurse -Force -ErrorAction SilentlyContinue }
  if ($Fresh -eq "1") {
    $lnk = Join-Path ([Environment]::GetFolderPath("Programs")) "Shoal.lnk"
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk); $s.TargetPath = Join-Path $AppDir "Shoal.exe"; $s.Save()
    Say "Added Shoal to the Start menu."
  }
  Say "Shoal $Version is installed in $AppDir. Opening it..."
  Start-Process (Join-Path $AppDir "Shoal.exe")
  Remove-Item $Tmp -Recurse -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
} catch {
  # put the previous version back if the new one could not be moved in
  if (-not (Test-Path (Join-Path $AppDir "Shoal.exe")) -and (Test-Path "$AppDir.old")) { Rename-Item "$AppDir.old" (Split-Path $AppDir -Leaf) }
  Write-Host "x Update failed: $_" -ForegroundColor Red
  Read-Host "Press Enter to close"
}
'@
$script = Join-Path $Tmp "finish.ps1"
Set-Content -Path $script -Value $finish -Encoding UTF8
Say "Finishing in a separate window (Shoal will close and reopen)..."
$cmd = '"{0}" -NoProfile -ExecutionPolicy Bypass -File "{1}" -New "{2}" -AppDir "{3}" -Tmp "{4}" -Version {5} -Fresh {6}' -f `
  (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"), $script, $New, $AppDir, $Tmp, $Version, $(if ($fresh) { "1" } else { "0" })
# Windows itself (WMI) starts that window, so it is not a child of this terminal: Claude Code and Shoal
# end everything they started when they close, which would stop the update halfway.
$started = $false
try { $started = (Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $env:SystemRoot }).ReturnValue -eq 0 } catch {}
if (-not $started) {
  if ($running.Count) { Say "If Shoal closes without reopening, run this command again from a PowerShell window outside Shoal." }
  Start-Process powershell.exe -ArgumentList $cmd.Substring($cmd.IndexOf('" ') + 2)
}
