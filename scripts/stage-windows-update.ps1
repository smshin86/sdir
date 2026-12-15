[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Installer,
    [Parameter(Mandatory=$true)][string]$NotesFile,
    [switch]$Stage,
    [switch]$DraftOnly
)
$ErrorActionPreference = 'Stop'
$repo = 'smshin86/sdir-releases'
if ($Stage -and $DraftOnly) { throw 'Choose -Stage or -DraftOnly.' }
$exe = (Resolve-Path -LiteralPath $Installer).Path
$notes = (Resolve-Path -LiteralPath $NotesFile).Path
$receiptPath = $exe + '.build.json'
$receipt = Get-Content -Raw -LiteralPath $receiptPath | ConvertFrom-Json
$name = [IO.Path]::GetFileName($exe)
if ($name -cnotmatch '^SDIR-windows-x64-setup-((?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8}))\.exe$') {
    throw 'Use a versioned Windows update from build-windows-update.ps1.'
}
$version = $Matches[1]
$digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
if ($receipt.artifactKind -cne 'combined-windows-installer' -or $receipt.appVersion -cne $version -or
    $receipt.setupSha256 -cne $digest -or $receipt.setupBytes -ne (Get-Item -LiteralPath $exe).Length -or
    $receipt.sourceCommit -cnotmatch '^[a-f0-9]{40}$' -or $receipt.updatePublicKey -cnotmatch '^[a-f0-9]{64}$' -or
    $receipt.testBuild -ne $false -or $receipt.resourceVerificationExitCode -ne 0) {
    throw 'The installer and the verified production build receipt do not agree.'
}
$tag = "v$version"
Write-Output "SDIR $version SHA-256 $digest"
if (-not ($Stage -or $DraftOnly)) { return }

$hasWindowsGh = [bool](Get-Command gh.exe -ErrorAction SilentlyContinue)
function Invoke-RepoGh([string[]]$Arguments) {
    if ($hasWindowsGh) { & gh.exe @Arguments }
    else { & wsl.exe --exec gh @Arguments }
}
if (-not $hasWindowsGh) {
    $exe = & wsl.exe --exec wslpath -u $exe
    if ($LASTEXITCODE -ne 0 -or -not $exe) { throw 'Cannot translate the installer path for GitHub CLI in WSL.' }
    $receiptPath = $exe + '.build.json'
    $notes = & wsl.exe --exec wslpath -u $notes
    if ($LASTEXITCODE -ne 0 -or -not $notes) { throw 'Cannot translate the release notes path for GitHub CLI in WSL.' }
}
$settings = Invoke-RepoGh @('api', "repos/$repo/environments/updater-signing")
if ($LASTEXITCODE -ne 0) { throw 'Configure the updater-signing environment and its required reviewer first.' }
$environment = $settings | ConvertFrom-Json
if ($environment.can_admins_bypass -ne $false -or
    -not ($environment.protection_rules | Where-Object { $_.type -eq 'required_reviewers' -and $_.reviewers.Count -gt 0 })) {
    throw 'The updater-signing environment needs a required reviewer and administrator bypass disabled.'
}
$configuredKey = Invoke-RepoGh @('api', "repos/$repo/environments/updater-signing/variables/SDIR_UPDATE_PUBLIC_KEY", '--jq', '.value')
if ($LASTEXITCODE -ne 0 -or $configuredKey -cne $receipt.updatePublicKey) {
    throw 'The build public key does not match the release signing environment.'
}
Invoke-RepoGh @('release','create',$tag,$exe,$receiptPath,'--repo',$repo,'--draft','--target','main','--title',"SDIR $version",'--notes-file',$notes)
if ($LASTEXITCODE -ne 0) { throw 'Release staging failed.' }
if ($DraftOnly) { return }
Invoke-RepoGh @('workflow','run','windows-release.yml','--repo',$repo,'--ref','main','-f',"version=$version",'-f',"sha256=$digest",'-f',"source_commit=$($receipt.sourceCommit)")
if ($LASTEXITCODE -ne 0) { throw 'The draft is staged. Dispatch windows-release.yml with the version, digest, and build receipt source commit to continue.' }
Write-Output "https://github.com/$repo/actions/workflows/windows-release.yml"
