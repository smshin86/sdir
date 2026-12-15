param(
    [Parameter(Mandatory=$true)][string]$ServiceExecutable,
    [Parameter(Mandatory=$true)][string]$OutputDirectory,
    [string]$PreviousServiceExecutable,
    [string]$AdditionalPreviousServiceExecutable,
    [string]$CompilerMetadataPath,
    [string]$PreviousServiceSha256,
    [string]$AdditionalPreviousServiceSha256
)
$ErrorActionPreference='Stop'
$repo = Split-Path $PSScriptRoot -Parent
$payload = (Resolve-Path -LiteralPath $ServiceExecutable).Path
if ((Split-Path $payload -Leaf) -ine 'SDIRIndexService.exe') {
    throw 'Use the compiled SDIRIndexService.exe payload.'
}
$iss = Join-Path $repo 'packaging\windows-index-service\SDIRIndex.iss'
$legacy = (Get-Content -LiteralPath (Join-Path (Split-Path -Parent $iss) 'legacy-0.6.3.sha256') -Raw).Trim()
if ($legacy -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid legacy SDIR 0.6.3 service SHA-256.' }
if (-not $CompilerMetadataPath) { $CompilerMetadataPath = Join-Path $repo 'docs\task-id\windows-installer\compiler.json' }
$pin = Get-Content -Raw -LiteralPath $CompilerMetadataPath | ConvertFrom-Json
if ($pin.version -ne '6.7.4') { throw 'Unexpected configured compiler version.' }
$compiler = Join-Path $pin.installedPath 'ISCC.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'Pinned compiler unavailable.' }
$destination = [IO.Path]::GetFullPath($OutputDirectory)
$setup = Join-Path $destination 'SDIR-windows-x64-index-service-setup.exe'
$receipt = $setup+'.build.json'
if ((Test-Path -LiteralPath $setup) -or (Test-Path -LiteralPath $receipt)) {
    throw 'The installer output directory already contains a build. Choose a new directory.'
}
New-Item -Path $destination -ItemType Directory -Force | Out-Null
$expected = (Get-FileHash -LiteralPath $payload -Algorithm SHA256).Hash.ToLowerInvariant()
$prior=$PreviousServiceSha256
$priorPath=''
$defines=@(('/DServiceExecutable='+$payload),('/DServiceSha256='+$expected),('/DLegacyPriorServiceSha256='+$legacy))
if ($PreviousServiceExecutable) {
    if ($prior) { throw 'Supply either the previous service executable or its verified SHA-256.' }
    $priorPath=(Resolve-Path -LiteralPath $PreviousServiceExecutable).Path
    if ((Split-Path $priorPath -Leaf) -ine 'SDIRIndexService.exe') { throw 'Use a verified previous SDIRIndexService.exe release.' }
    $prior=(Get-FileHash -LiteralPath $priorPath -Algorithm SHA256).Hash.ToLowerInvariant()
}
if ($prior) {
    if ($prior -cnotmatch '^[a-f0-9]{64}$' -or $prior -ceq $expected) { throw 'Invalid previous service SHA-256.' }
    $defines+=('/DPriorServiceSha256='+$prior)
}
$additionalPrior=$AdditionalPreviousServiceSha256
$additionalPath=''
if ($AdditionalPreviousServiceExecutable) {
    if ($additionalPrior) { throw 'Supply either the additional previous service executable or its verified SHA-256.' }
    $additionalPath=(Resolve-Path -LiteralPath $AdditionalPreviousServiceExecutable).Path
    if ((Split-Path $additionalPath -Leaf) -ine 'SDIRIndexService.exe') { throw 'Use a verified previous SDIRIndexService.exe release.' }
    $additionalPrior=(Get-FileHash -LiteralPath $additionalPath -Algorithm SHA256).Hash.ToLowerInvariant()
}
if ($additionalPrior) {
    if ($additionalPrior -cnotmatch '^[a-f0-9]{64}$' -or $additionalPrior -ceq $expected -or $additionalPrior -ceq $prior) {
        throw 'Invalid additional previous service SHA-256.'
    }
    $defines+=('/DAdditionalPriorServiceSha256='+$additionalPrior)
}
$ErrorActionPreference='Continue'
& $compiler @defines ('/O'+$destination) $iss
$code = $LASTEXITCODE
$ErrorActionPreference='Stop'
if ($code -ne 0) { exit $code }
if (-not (Test-Path -LiteralPath $setup -PathType Leaf)) { throw 'The compiler returned no setup executable.' }
$after = (Get-FileHash -LiteralPath $payload -Algorithm SHA256).Hash.ToLowerInvariant()
if ($after -cne $expected) { throw 'The service executable changed during packaging.' }
if ($priorPath -and ((Get-FileHash -LiteralPath $priorPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $prior)) { throw 'The prior release changed during packaging.' }
if ($additionalPath -and ((Get-FileHash -LiteralPath $additionalPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $additionalPrior)) { throw 'The additional prior release changed during packaging.' }
@{
    legacyPriorServiceSha256=$legacy
    additionalPriorServiceSha256=$additionalPrior
    priorServiceSha256=$prior
    setupSha256=(Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant()
    serviceSha256=$expected
    sourceSha256=(Get-FileHash -LiteralPath $iss -Algorithm SHA256).Hash.ToLowerInvariant()
    setupSignature=(Get-AuthenticodeSignature -LiteralPath $setup).Status.ToString()
    serviceSignature=(Get-AuthenticodeSignature -LiteralPath $payload).Status.ToString()
} | ConvertTo-Json | Set-Content -LiteralPath $receipt -Encoding UTF8
Write-Output $setup
exit 0
