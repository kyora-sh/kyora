# Installs the kyora CLI into ~\.local\bin:
#   irm https://kyora.sh/install.ps1 | iex
# $env:KYORA_VERSION = "0.9.0" installs that version instead of the newest. Needs no administrator.
& {
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue"
  # Windows PowerShell 5.1 may still start without it
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $releases = "https://api.github.com/repos/kyora-sh/kyora/releases"
  $downloads = "https://github.com/kyora-sh/kyora/releases/download"
  # a local server that stands in for GitHub
  if ($env:KYORA_INSTALL_URL) {
    if ($env:KYORA_INSTALL_URL -notmatch '^http://127\.0\.0\.1:\d+$') { throw "kyora: KYORA_INSTALL_URL takes http://127.0.0.1:<port>" }
    $releases = $env:KYORA_INSTALL_URL
    $downloads = "$env:KYORA_INSTALL_URL/download"
  }

  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  # an x64 PowerShell on an ARM machine is told AMD64: the registry has the machine's own
  $machine = (Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment").PROCESSOR_ARCHITECTURE
  if ($arch -eq "AMD64" -and $machine -eq "ARM64") { $arch = $machine }
  $archive = switch ($arch) {
    "AMD64" { "kyora-x86_64-pc-windows-msvc.zip" }
    "ARM64" { "kyora-aarch64-pc-windows-msvc.zip" }
    default { throw "kyora: there is no build for Windows $arch" }
  }
  $dir = Join-Path $env:USERPROFILE ".local\bin"
  $program = Join-Path $dir "kyora.exe"

  # the newest CLI release: the repository's other packages have releases too, so it may be some pages down
  $version = $env:KYORA_VERSION
  for ($page = 1; -not $version; $page++) {
    try { $listed = @((Invoke-RestMethod "${releases}?per_page=100&page=$page") | ForEach-Object { $_ }) }
    catch { throw "kyora: cannot look up the releases on GitHub, which allows 60 lookups an hour from one address; `$env:KYORA_VERSION needs none ($_)" }
    if ($listed.Count -eq 0) { throw "kyora: found no release of the CLI" }
    $version = $listed | Where-Object { $_.tag_name -match '^cli-v\d+\.\d+\.\d+$' } | ForEach-Object { [version]$_.tag_name.Substring(5) } | Sort-Object | Select-Object -Last 1
  }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) "kyora-install-$PID"
  $fresh = Join-Path $dir ".kyora-install-$PID.exe"
  New-Item -ItemType Directory -Force $tmp, $dir | Out-Null
  try {
    Write-Output "downloading kyora $version"
    $download = {
      param($file)
      try { Invoke-WebRequest -UseBasicParsing "$downloads/cli-v$version/$file" -OutFile (Join-Path $tmp $file) }
      catch { throw "kyora: cannot download $file of kyora $version ($_)" }
    }
    & $download "SHA256SUMS"
    $expected = Get-Content (Join-Path $tmp "SHA256SUMS") | ForEach-Object { , ($_ -split '\s+') } | Where-Object { $_[1] -eq $archive } | ForEach-Object { $_[0] }
    if (-not $expected) { throw "kyora: kyora $version has no build for Windows $arch; nothing was installed" }
    & $download $archive
    # .NET, as PowerShell 5.1 does not find Get-FileHash and Expand-Archive when PowerShell 7 started it
    $hash = [Security.Cryptography.SHA256]::Create().ComputeHash([IO.File]::ReadAllBytes((Join-Path $tmp $archive)))
    if (([BitConverter]::ToString($hash) -replace "-") -ne $expected) { throw "kyora: $archive does not match its checksum in SHA256SUMS; nothing was installed" }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $tmp $archive), $tmp)
    # tries for up to 5 seconds, as a virus scanner may hold a program for a moment
    $patiently = {
      param($change)
      for ($try = 1; ; $try++) {
        try { & $change; return }
        catch { if ($try -eq 50) { throw } }
        Start-Sleep -Milliseconds 100
      }
    }
    # renames at the end, so there is never half a program at its path; the temporary folder may be on another disk
    & $patiently { Move-Item (Join-Path $tmp "kyora.exe") $fresh }
    & $fresh --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "kyora: kyora $version does not run on this machine; nothing was installed" }
    # Windows renames a running program but does not overwrite or delete it: that one goes with a later install
    $old = Join-Path $dir ".kyora-update-old-$PID.exe"
    & $patiently {
      if (Test-Path $program) { Move-Item $program $old }
      try { Move-Item $fresh $program }
      catch {
        if (Test-Path $old) { & $patiently { Move-Item $old $program } }
        throw $_
      }
    }
    Remove-Item (Join-Path $dir ".kyora-update-old*.exe") -ErrorAction SilentlyContinue
  }
  finally {
    # Windows, or a virus scanner, may hold a program for a moment after it ran
    for ($try = 0; $try -lt 50 -and (Test-Path $tmp, $fresh -ErrorAction SilentlyContinue) -contains $true; $try++) {
      if ($try) { Start-Sleep -Milliseconds 100 }
      Remove-Item -Recurse -Force $tmp, $fresh -ErrorAction SilentlyContinue
    }
  }
  Write-Output "kyora $version is installed: $program"

  if (($env:Path -split ";") -notcontains $dir) {
    Write-Output "$dir is not on your PATH. This adds it for new terminals:"
    Write-Output "  [Environment]::SetEnvironmentVariable('Path', '$dir;' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')"
  }
  else {
    $first = (Get-Command kyora -ErrorAction SilentlyContinue).Source
    if ($first -ne $program) { Write-Output "another kyora comes first on your PATH: $first" }
  }
}
