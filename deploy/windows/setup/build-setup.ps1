param(
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [string]$ProductVersion = '3.7.1',
    [string]$WindowsNodeArchive,
    [string]$ClientInstaller,
    [string]$SigningCertificateThumbprint,
    [string]$SignTool,
    [switch]$NpmOffline,
    [switch]$SetupOnly
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitOperatingSystem) { throw 'Windows x64 is required.' }
if ($ProductVersion -cnotmatch '^\d+\.\d+\.\d+(-[a-z0-9.-]+)?$') { throw 'Invalid product version.' }
if ($SigningCertificateThumbprint -and ($SigningCertificateThumbprint -notmatch '^[0-9a-f]{40}$' -or -not $SignTool)) {
    throw 'Signing requires the code-signing certificate thumbprint and a trusted Windows SDK SignTool path.'
}
if ($SignTool) { $SignTool = (Resolve-Path -LiteralPath $SignTool).Path }
if ($WindowsNodeArchive) { $WindowsNodeArchive = (Resolve-Path -LiteralPath $WindowsNodeArchive).Path }
$repository = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
if ($ClientInstaller) {
    if ($SetupOnly) { throw 'A desktop installer belongs to the complete Windows package.' }
    $ClientInstaller = (Resolve-Path -LiteralPath $ClientInstaller).Path
    $clientMetadata = Get-Item -LiteralPath (Join-Path (Split-Path -Parent $ClientInstaller) 'stepmark-client.json')
    if ($clientMetadata.PSIsContainer -or $clientMetadata.Length -gt 4096) { throw 'Invalid desktop build metadata file.' }
    $pairedClient = Get-Content -Raw -LiteralPath $clientMetadata.FullName | ConvertFrom-Json
    $desktopConfiguration = Get-Content -Raw -LiteralPath (Join-Path $repository 'apps\desktop\src-tauri\tauri.conf.json') | ConvertFrom-Json
    if ($pairedClient.schemaVersion -ne 1 -or $pairedClient.productVersion -cne $desktopConfiguration.version -or
        $pairedClient.serverOrigin -cne 'http://127.0.0.1:8080' -or $pairedClient.sourceRevision -cnotmatch '^[0-9a-f]{40}$' -or
        $pairedClient.executableSha256 -cnotmatch '^[0-9a-f]{64}$' -or $pairedClient.installerSha256 -cnotmatch '^[0-9a-f]{64}$') {
        throw 'The desktop metadata must describe the matching trusted local Windows build.'
    }
    $expectedRevision = if ($env:GITHUB_ACTIONS -eq 'true') { $env:GITHUB_SHA }
        elseif ((Test-Path -LiteralPath (Join-Path $repository '.git')) -and (Get-Command git -ErrorAction SilentlyContinue)) {
            $head = & git -C $repository rev-parse HEAD
            if ($LASTEXITCODE -ne 0) { throw 'Cannot determine the source revision for the desktop attachment.' }
            $head
        }
    if ($expectedRevision -and $pairedClient.sourceRevision -cne $expectedRevision) {
        throw 'The desktop artifact was built from a different source revision.'
    }
    if ((Get-FileHash -LiteralPath $ClientInstaller -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pairedClient.installerSha256) {
        throw 'The desktop installer does not match its trusted build metadata.'
    }
    if ($SigningCertificateThumbprint) {
        $clientSignature = Get-AuthenticodeSignature -LiteralPath $ClientInstaller
        if ($clientSignature.Status -ne 'Valid' -or $clientSignature.SignerCertificate.Thumbprint -ne $SigningCertificateThumbprint) {
            throw 'A signed package requires a desktop installer with the approved publisher signature.'
        }
    }
}
$outputParent = [IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $outputParent) { throw 'Setup output must be a new directory.' }
$nodeVersion = '24.14.1'
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$npmCli = Join-Path (Split-Path -Parent $node) 'node_modules\npm\bin\npm-cli.js'
$prismaEngine = Join-Path $repository 'node_modules\@prisma\engines\schema-engine-windows.exe'
$nodeArchiveHash = '6e50ce5498c0cebc20fd39ab3ff5df836ed2f8a31aa093cecad8497cff126d70'
$nodeBinaryHash = '58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f'
$scratchBase = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$scratch = Join-Path $scratchBase ('StepMark-build-' + [Guid]::NewGuid().ToString('N'))

function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Build command failed with exit code $LASTEXITCODE." }
}

function Assert-Hash([string]$Path, [string]$Expected) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Expected) {
        throw 'The SHA-256 does not match the checked-in official Windows Node digest.'
    }
}

function Sign-Executable([string]$Path) {
    if (!$SigningCertificateThumbprint) { return }
    Invoke-Checked $SignTool @('sign', '/sha1', $SigningCertificateThumbprint, '/fd', 'SHA256',
        '/tr', 'http://timestamp.digicert.com', '/td', 'SHA256', $Path) | Out-Host
    $signature = Get-AuthenticodeSignature -FilePath $Path
    if ($signature.Status -ne 'Valid' -or
        $signature.SignerCertificate.Thumbprint -ne $SigningCertificateThumbprint) {
        throw 'Authenticode signature verification failed.'
    }
}

function Publish-Setup([string]$PublishDirectory, [string]$ManifestHash) {
    Push-Location -LiteralPath $PSScriptRoot
    try {
        Invoke-Checked 'dotnet' @('restore', 'StepMark.Setup.App/StepMark.Setup.App.csproj', '--locked-mode') | Out-Host
        Invoke-Checked 'dotnet' @('publish', 'StepMark.Setup.App/StepMark.Setup.App.csproj', '-c', 'Release',
            '--no-restore', '-o', $PublishDirectory,
            "-p:StepMarkProductVersion=$ProductVersion", "-p:StepMarkReleaseManifestSha256=$ManifestHash") | Out-Host
    } finally { Pop-Location }
    $exe = Join-Path $PublishDirectory 'StepMark-Setup.exe'
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Publishing did not produce StepMark-Setup.exe.' }
    Sign-Executable $exe
    return $exe
}

function Write-Checksums([string]$Directory) {
    Get-ChildItem -LiteralPath $Directory -File | Where-Object { $_.Extension -in '.exe','.json' } |
        Sort-Object Name | ForEach-Object {
            '{0}  {1}' -f (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant(), $_.Name
        } | Set-Content -LiteralPath (Join-Path $Directory 'SHA256SUMS.txt') -Encoding ascii
    $notice = if ($SigningCertificateThumbprint) { 'StepMark signed Windows x64 build.' }
        else { 'StepMark unsigned Windows x64 test preview. Use only the trusted build artifact and its supplied checksums.' }
    Set-Content -LiteralPath (Join-Path $Directory 'BUILD-NOTICE.txt') -Value $notice -Encoding utf8
}

function Publish-Standalone([string]$ManifestHash = '') {
    $standalone = Join-Path $outputParent 'setup'
    New-Item -ItemType Directory -Path $standalone | Out-Null
    $standaloneExe = Publish-Setup (Join-Path $scratch 'setup-source') $ManifestHash
    Copy-Item -LiteralPath $standaloneExe -Destination $standalone
    Write-Checksums $standalone
}

New-Item -ItemType Directory -Path $scratch, $outputParent | Out-Null
try {
    if ($SetupOnly) { Publish-Standalone; return }

    if ((& $node --version) -cne "v$nodeVersion" -or !(Test-Path -LiteralPath $npmCli -PathType Leaf)) {
        throw "Release assembly requires the official Windows x64 Node.js $nodeVersion distribution with npm."
    }
    if (!(Test-Path -LiteralPath $prismaEngine -PathType Leaf)) {
        throw 'Missing generated Windows Prisma schema engine. Run locked dependency installation and Prisma generation first.'
    }
    if (!$WindowsNodeArchive) {
        $WindowsNodeArchive = Join-Path $scratch 'node-win-x64.zip'
        Invoke-WebRequest -Uri "https://nodejs.org/download/release/v$nodeVersion/node-v$nodeVersion-win-x64.zip" `
            -OutFile $WindowsNodeArchive -MaximumRedirection 0 -TimeoutSec 600
    }
    Assert-Hash $WindowsNodeArchive $nodeArchiveHash
    $nodeExtract = Join-Path $scratch 'node'
    Expand-Archive -LiteralPath $WindowsNodeArchive -DestinationPath $nodeExtract
    $portableRoot = Join-Path $nodeExtract "node-v$nodeVersion-win-x64"
    $portableNode = Join-Path $portableRoot 'node.exe'
    Assert-Hash $portableNode $nodeBinaryHash
    $sig = Get-AuthenticodeSignature -FilePath $portableNode
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '^CN=OpenJS Foundation(?:,|$)') {
        throw 'Bundled Node is not signed by the expected OpenJS Foundation publisher.'
    }

    $full = Join-Path $outputParent 'full'
    $managerDir = Join-Path $scratch 'manager'
    & (Join-Path $PSScriptRoot '..\build-manager.ps1') -OutputDirectory $managerDir | Out-Host
    $hostExe = Join-Path $managerDir 'StepMark-Native-Resource-Host.exe'
    $oldHost = $env:STEPMARK_NATIVE_RESOURCE_HOST
    $oldHostHash = $env:STEPMARK_NATIVE_RESOURCE_HOST_SHA256
    Push-Location -LiteralPath $repository
    try {
        $env:STEPMARK_NATIVE_RESOURCE_HOST = $hostExe
        $env:STEPMARK_NATIVE_RESOURCE_HOST_SHA256 = (Get-FileHash -LiteralPath $hostExe -Algorithm SHA256).Hash.ToLowerInvariant()
        Invoke-Checked $node @('deploy/windows/build-release.mjs', "--output=$full") | Out-Host
    } finally {
        $env:STEPMARK_NATIVE_RESOURCE_HOST = $oldHost
        $env:STEPMARK_NATIVE_RESOURCE_HOST_SHA256 = $oldHostHash
        Pop-Location
    }
    $manager = Join-Path $managerDir 'StepMark-Server-Manager.exe'
    Sign-Executable $manager
    Copy-Item -LiteralPath $manager -Destination $full

    $portableDestination = Join-Path $full 'runtime\node'
    New-Item -ItemType Directory -Path $portableDestination | Out-Null
    Copy-Item -LiteralPath $portableNode,(Join-Path $portableRoot 'LICENSE') -Destination $portableDestination
    if ($ClientInstaller) {
        $client = Join-Path $full 'client'
        New-Item -ItemType Directory -Path $client | Out-Null
        $stagedInstaller = Join-Path $client 'StepMark-Client-Setup.exe'
        Copy-Item -LiteralPath $ClientInstaller -Destination $stagedInstaller
        if ((Get-FileHash -LiteralPath $stagedInstaller -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pairedClient.installerSha256) {
            throw 'The desktop installer changed during staging.'
        }
        [ordered]@{
            schemaVersion = 1
            productVersion = $pairedClient.productVersion
            serverOrigin = $pairedClient.serverOrigin
            executableSha256 = $pairedClient.executableSha256
            installerSha256 = $pairedClient.installerSha256
            sourceRevision = $pairedClient.sourceRevision
        } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $client 'stepmark-client.json') -Encoding ascii
    }

    Push-Location -LiteralPath $full
    try {
        $npmArguments = @($npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund')
        if ($NpmOffline) { $npmArguments += '--offline' }
        Invoke-Checked $node $npmArguments | Out-Host
    } finally { Pop-Location }
    Copy-Item -LiteralPath $prismaEngine -Destination (Join-Path $full 'node_modules\@prisma\engines\schema-engine-windows.exe')

    $seal = Join-Path $PSScriptRoot 'seal-release.mjs'
    $manifestHash = (Invoke-Checked $node @($seal, $full, $ProductVersion)).Trim()
    if ($manifestHash -cnotmatch '^[a-f0-9]{64}$') { throw 'Setup payload manifest pin could not be determined.' }
    $fullExe = Publish-Setup (Join-Path $scratch 'setup-full') $manifestHash
    Copy-Item -LiteralPath $fullExe -Destination $full
    Write-Checksums $full
    Publish-Standalone $manifestHash
    Write-Host "Full payload: $full"
} finally {
    if ((Test-Path -LiteralPath $scratch -PathType Container) -and
        [IO.Path]::GetFullPath($scratch).StartsWith($scratchBase + '\StepMark-build-', [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $scratch -Recurse -Force
    }
}
