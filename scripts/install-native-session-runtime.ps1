param([string]$UserDirectory = [Environment]::GetFolderPath('UserProfile'), [string]$Archive)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or ![Environment]::Is64BitOperatingSystem) { throw 'Windows x64 required.' }
$root = Join-Path $UserDirectory '.codex\bridge\runtime'
[IO.Directory]::CreateDirectory($root) | Out-Null
$asset = 'codex-app-server-package-x86_64-pc-windows-msvc.tar.gz'
$version = [version]'0.177.3'
$expected = '2dd369cfcba5c45c9eac0e7190f470725a5583643e131830968d39d656a39943'
$binary = 'bin\codex-app-server.exe'
$marker = 'verified-package.sha256'
function Get-ReleaseFile([string]$Url, [string]$Destination, [int]$Seconds) {
    & curl.exe -q -fsSL --proto '=https' --connect-timeout 12 --max-time $Seconds -o $Destination $Url
    if ($LASTEXITCODE) { throw "Codex release download failed ($LASTEXITCODE)." }
}
$deadline = [datetime]::UtcNow.AddSeconds(360)
while (!$lock) {
    try { $lock = [IO.File]::Open((Join-Path $root 'install.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch [IO.IOException] {
        if ([datetime]::UtcNow -gt $deadline) { throw }
        Start-Sleep -Milliseconds 500
    }
}
$stage = Join-Path $root ('.stage-' + [guid]::NewGuid())
try {
    [IO.Directory]::CreateDirectory($stage) | Out-Null
    $current = Get-ChildItem -LiteralPath $root -Directory | Where-Object {
        $_.Name -match '^\d+\.\d+\.\d+$' -and (Test-Path -LiteralPath (Join-Path $_.FullName $binary) -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $_.FullName $marker) -PathType Leaf)
    } | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
    if (!$Archive) {
        $metadata = Join-Path $stage 'latest.json'
        try {
            Get-ReleaseFile 'https://api.github.com/repos/openai/codex/releases/latest' $metadata 25
            $release = Get-Content -LiteralPath $metadata -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($release.draft -or $release.prerelease -or $release.tag_name -cnotmatch '^rust-v(\d+\.\d+\.\d+)$') { throw 'Unexpected Codex release.' }
            $latest = [version]$Matches[1]
            if ($latest -gt $version) {
                $packages = @($release.assets | Where-Object { $_.name -ceq $asset })
                if ($packages.Count -ne 1 -or $packages[0].digest -notmatch '^sha256:([a-f0-9]{64})$') { throw 'Missing Codex package digest.' }
                $expected = $Matches[1]
                $version = $latest
            }
        } catch {
            if ($current) { throw }
            # Bootstrap from the pinned stable package when release discovery is unavailable.
        }
        if (Test-Path -LiteralPath $metadata) { Remove-Item -LiteralPath $metadata }
    }
    if ($current -and [version]$current.Name -ge $version) { return }
    $target = Join-Path $root $version.ToString()
    if (!$Archive) {
        $Archive = Join-Path $stage 'package.tar.gz'
        Get-ReleaseFile "https://github.com/openai/codex/releases/download/rust-v$version/$asset" $Archive 300
    }
    if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $expected) { throw 'Native runtime package checksum mismatch.' }
    $entries = @(& tar.exe -tzf $Archive)
    if ($LASTEXITCODE -or ($entries | Where-Object { $_ -match '(^[/\\]|:|(^|[/\\])\.\.([/\\]|$))' -or $_ -notmatch '^(bin/|codex-path/|codex-resources/|codex-package.json$)' })) { throw 'Unexpected native package entries.' }
    & tar.exe -xzf $Archive -C $stage
    if ($LASTEXITCODE) { throw 'Native runtime extraction failed.' }
    $exe = Join-Path $stage $binary
    $actual = & $exe --version
    if ($LASTEXITCODE -or $actual -cne "codex-app-server $version") { throw 'Unexpected app-server version.' }
    $help = & $exe --help | Out-String
    if ($LASTEXITCODE -or $help -notmatch '--session-source' -or $help -notmatch '--listen') { throw 'Unsupported app-server interface.' }
    if (Test-Path -LiteralPath (Join-Path $stage 'package.tar.gz')) { Remove-Item -LiteralPath (Join-Path $stage 'package.tar.gz') }
    [IO.File]::WriteAllText((Join-Path $stage $marker), $expected)
    [IO.Directory]::Move($stage, $target)
    Write-Output "Codex app-server $version installed."
} finally {
    $lock.Dispose()
    if ((Split-Path $stage -Parent) -eq $root -and (Split-Path $stage -Leaf) -match '^\.stage-[0-9a-f-]{36}$' -and (Test-Path -LiteralPath $stage)) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}
