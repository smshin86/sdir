[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$OutputDirectory,
    [Parameter(Mandatory=$true)][string]$CompilerMetadataPath,
    [string]$PreviousAppReceipt,
    [string]$PreviousServiceExecutable,
    [string]$AdditionalPreviousServiceExecutable,
    [string]$PreviousServiceSha256,
    [string]$AdditionalPreviousServiceSha256
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$compiler = (Resolve-Path -LiteralPath $CompilerMetadataPath).Path
if (Test-Path -LiteralPath $output) { throw 'Use a new output directory for the update bundle.' }
if ($env:SDIR_UPDATE_PUBLIC_KEY -cnotmatch '^[a-f0-9]{64}$') { throw 'Set SDIR_UPDATE_PUBLIC_KEY to the release signing public key in lowercase hex.' }
$manifest = Get-Content -Raw -LiteralPath (Join-Path $repo 'Cargo.toml')
if ($manifest -notmatch '(?m)^version = "([0-9]+\.[0-9]+\.[0-9]+)"\r?$') { throw 'Cargo.toml must declare a stable version.' }
$version = $Matches[1]
function Invoke-SourceGit([string[]]$Arguments) {
    Push-Location -LiteralPath $repo
    try {
        if (Get-Command git.exe -ErrorAction SilentlyContinue) { & git.exe @Arguments }
        else { & wsl.exe --exec git @Arguments }
        if ($LASTEXITCODE -ne 0) { throw 'Git cannot inspect the Windows release source tree.' }
    } finally { Pop-Location }
}
$commit = Invoke-SourceGit @('rev-parse','HEAD')
if ($commit -cnotmatch '^[a-f0-9]{40}$') { throw 'Cannot identify the source commit.' }
$status = Invoke-SourceGit @('status','--porcelain','--untracked-files=normal')
if ($status) { throw 'Build a release from a committed, clean source tree.' }
$compilerInfo = Get-Content -Raw -LiteralPath $compiler | ConvertFrom-Json
if ($compilerInfo.version -ne '6.7.4' -or -not $compilerInfo.installedPath -or
    $compilerInfo.sha256 -cnotmatch '^[a-f0-9]{64}$' -or -not $compilerInfo.bytes -or
    $compilerInfo.authenticode -cne 'Valid' -or $compilerInfo.publisher -notmatch 'Pyrsys B\.V\.') {
    throw 'Compiler metadata must describe the verified Inno Setup 6.7.4 installer and its signature.'
}
$iscc = Get-Item -LiteralPath (Join-Path $compilerInfo.installedPath 'ISCC.exe')
$isccSignature = Get-AuthenticodeSignature -LiteralPath $iscc.FullName
if ($compilerInfo.version -ne '6.7.4' -or
    $isccSignature.Status -ne 'Valid' -or $isccSignature.SignerCertificate.Subject -notmatch 'Pyrsys B\.V\.') {
    throw 'Use the signed Inno Setup 6.7.4 compiler.'
}

New-Item -ItemType Directory -Path $output | Out-Null
$payload = Join-Path $output 'payload'
$target = $env:CARGO_TARGET_DIR
if (-not $target) {
    $target = Join-Path $env:LOCALAPPDATA 'SDIR-build\target'
}
$env:CARGO_TARGET_DIR = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($target)
$windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
function Invoke-Packager([string]$Name, [string[]]$Arguments) {
    & $windowsPowerShell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot $Name) @Arguments
    if ($LASTEXITCODE -ne 0) { throw ('{0} failed with exit code {1}' -f $Name, $LASTEXITCODE) }
}
Invoke-Packager 'build-windows.ps1' @('-Test', '-OutputDirectory', $payload)
$exe = Join-Path $payload 'SDIR.exe'
$service = Join-Path $env:CARGO_TARGET_DIR 'x86_64-pc-windows-msvc\release\SDIRIndexService.exe'
$zip = Join-Path $payload 'SDIR-windows-x64-portable.zip'
Invoke-Packager 'package-portable.ps1' @('-Executable', $exe, '-OutputPath', $zip)
$copiedDocs = @('reference-features.md','distribution.md','shortcuts.md','remaining-features.md','test-summary.md',
    'performance-improvement.md','performance-comparison.md','development-storage.md','everything-analysis.md')
foreach ($doc in $copiedDocs) {
    Copy-Item -LiteralPath (Join-Path (Join-Path $repo 'docs') $doc) -Destination (Join-Path $payload 'docs')
}
Copy-Item -LiteralPath (Join-Path $repo 'scripts\check-runtime.ps1'),(Join-Path $repo 'packaging\Start-SDIR.cmd') -Destination $payload
$appSetup = Join-Path $output 'app-installer.exe'
$appArgs = @('-OutputPath', $appSetup, '-CandidateDirectory', $payload, '-CompilerMetadataPath', $compiler)
if ($PreviousAppReceipt) { $appArgs += @('-PreviousAppReceipt', (Resolve-Path -LiteralPath $PreviousAppReceipt).Path) }
Invoke-Packager 'package-installer.ps1' $appArgs
$prior = @()
if ($PreviousServiceExecutable) { $prior += @('-PreviousServiceExecutable', (Resolve-Path -LiteralPath $PreviousServiceExecutable).Path) }
if ($AdditionalPreviousServiceExecutable) { $prior += @('-AdditionalPreviousServiceExecutable', (Resolve-Path -LiteralPath $AdditionalPreviousServiceExecutable).Path) }
if ($PreviousServiceSha256) { $prior += @('-PreviousServiceSha256', $PreviousServiceSha256) }
if ($AdditionalPreviousServiceSha256) { $prior += @('-AdditionalPreviousServiceSha256', $AdditionalPreviousServiceSha256) }
Invoke-Packager 'package-index-service.ps1' (@('-ServiceExecutable', $service, '-OutputDirectory', $output, '-CompilerMetadataPath', $compiler) + $prior)
$installer = Join-Path $output "SDIR-windows-x64-setup-$version.exe"
Invoke-Packager 'package-combined-installer.ps1' (@('-AppSetup', $appSetup, '-ServiceSetup', (Join-Path $output 'SDIR-windows-x64-index-service-setup.exe'),
    '-ServiceExecutable', $service, '-OutputPath', $installer) + $prior)
$receiptFile = $installer + '.build.json'
$receipt = Get-Content -Raw -LiteralPath $receiptFile | ConvertFrom-Json
if ($receipt.appVersion -cne $version -or $receipt.testBuild -or $receipt.resourceVerificationExitCode -ne 0) {
    throw 'The combined installer receipt does not match the production build.'
}
$receipt | Add-Member -NotePropertyName sourceCommit -NotePropertyValue $commit
$receipt | Add-Member -NotePropertyName updatePublicKey -NotePropertyValue $env:SDIR_UPDATE_PUBLIC_KEY
[IO.File]::WriteAllText($receiptFile, ($receipt | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
Write-Output $installer
