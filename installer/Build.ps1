[CmdletBinding()]
param(
    [string]$Version = '1.0.0',
    [string]$Publisher = 'Taboada',
    [string]$Author = 'Taboada',
    [string]$Contact = 'https://github.com/TaWADAaaa/Veilmark/issues',
    [string]$PublishDir = (Join-Path $PSScriptRoot '..\build\publish'),
    [string]$BinaryName = 'Veilmark.exe',
    [string]$IconPath,
    [string]$OutputPath,
    [switch]$SmokePackage
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-StableId([string]$Label) {
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($Label))).Substring(0, 24)
}

function Get-StableGuid([string]$Label) {
    $bytes = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($Label))[0..15]
    $bytes[7] = ($bytes[7] -band 15) -bor 128
    $bytes[8] = ($bytes[8] -band 63) -bor 128
    [Guid]::new([byte[]]$bytes).ToString('D')
}

function Escape-Xml([string]$Value) { [Security.SecurityElement]::Escape($Value) }

if ($Version -notmatch '^\d{1,3}\.\d{1,3}\.\d{1,5}$') { throw 'Use an MSI version of the form Major.Minor.Build.' }
$release = [version]$Version
if ($release.Major -gt 255 -or $release.Minor -gt 255 -or $release.Build -gt 65535) {
    throw 'MSI versions allow up to 255.255.65535.'
}
$Version=$release.ToString(3)
if (@($Author,$Publisher) | Where-Object {$_ -match '[\x00-\x1f<>&"'';]' -or [string]::IsNullOrWhiteSpace($_)}) {
    throw 'Product publisher or author is invalid.'
}
if ($Contact -notmatch '^https://[A-Za-z0-9.-]+(?:/[A-Za-z0-9._%/~-]*)?$') { throw 'Support contact must be a public HTTPS URL.' }
if ($BinaryName -notmatch '^[A-Za-z0-9_.-]+\.exe$') { throw 'The package entry point must be an executable in the publish directory.' }

$product = if ($SmokePackage) { 'Veilmark QA' } else { 'Veilmark' }
$upgrade = if ($SmokePackage) { 'c329d802-b16c-4d9e-8d49-d336777fc8bd' } else { '359b524b-13b4-49ea-924e-9d3f56483415' }
$publish = (Resolve-Path -LiteralPath $PublishDir).Path
if (!$IconPath) {
    $candidates = @((Join-Path $publish 'Veilmark.ico'), (Join-Path $PSScriptRoot '..\assets\Veilmark.ico'))
    $IconPath = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (!$IconPath) { throw 'Pass -IconPath with the path to Veilmark.ico.' }
}
$icon = (Resolve-Path -LiteralPath $IconPath).Path
$exe = Get-Item -LiteralPath (Join-Path $publish $BinaryName)
if ($exe.PSIsContainer) { throw 'The executable entry point is not a file.' }

$tools = & (Join-Path $PSScriptRoot 'Fetch-Tools.ps1')
$candle = Join-Path $tools 'candle.exe'
$light = Join-Path $tools 'light.exe'

$build = Join-Path $PSScriptRoot "obj\$product-$Version"
New-Item -ItemType Directory -Force -Path $build | Out-Null
if (!$OutputPath) { $OutputPath = Join-Path $PSScriptRoot "artifacts\$product-$Version-win-x64.msi" }
$Destination = [IO.Path]::GetFullPath($OutputPath)
if ([IO.Path]::GetExtension($Destination) -ine '.msi') { throw 'MSI output must have a .msi suffix.' }
New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($Destination)) | Out-Null

$tree = Get-ChildItem -LiteralPath $publish -Recurse -Force
if ($tree | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) {
    throw 'The publish tree contains a symbolic link or junction.'
}
$payload = @($tree | Where-Object {
    !$_.PSIsContainer -and $_.Extension -notin @('.pdb','.tmp','.log') -and $_.Name -notin @('.DS_Store','Thumbs.db')
} | Sort-Object FullName)
if (!(($payload | Where-Object { $_.FullName -ieq $exe.FullName }))) { throw 'Veilmark.exe is missing from the published payload.' }

$folders = [ordered]@{}
$folders['.'] = 'INSTALLFOLDER'
foreach ($file in $payload) {
    $parent = [IO.Path]::GetDirectoryName([IO.Path]::GetRelativePath($publish, $file.FullName))
    $lineage = @()
    while ($parent) {
        $lineage = @($parent) + $lineage
        $parent = [IO.Path]::GetDirectoryName($parent)
    }
    foreach ($entry in $lineage) {
        if (!$folders.Contains($entry)) { $folders[$entry] = 'Dir_' + (Get-StableId $entry.ToLowerInvariant()) }
    }
}

$content = [Text.StringBuilder]::new()
$refs = [Collections.Generic.List[string]]::new()
$null = $content.AppendLine('<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi"><Fragment>')
foreach ($entry in $folders.Keys) {
    $folder = $folders[$entry]
    $null = $content.AppendLine('<DirectoryRef Id="' + $folder + '">')
    foreach ($folderChild in $folders.Keys) {
        if ($folderChild -eq '.') { continue }
        $label = [IO.Path]::GetDirectoryName($folderChild)
        if (!$label) { $label = '.' }
        if ($label -ine $entry) { continue }
        $leaf = Escape-Xml ([IO.Path]::GetFileName($folderChild))
        $null = $content.AppendLine('<Directory Id="' + $folders[$folderChild] + '" Name="' + $leaf + '"/>')
    }

    $cleanup = 'Scope_' + (Get-StableId $entry.ToLowerInvariant())
    $guid = Get-StableGuid "$upgrade/folder/$($entry.ToLowerInvariant())"
    $null = $content.AppendLine('<Component Id="' + $cleanup + '" Guid="' + $guid + '" Win64="yes"><RemoveFolder Id="Remove_' + $cleanup + '" On="uninstall"/>')
    $null = $content.AppendLine('<RegistryValue Root="HKCU" Key="Software\' + $product + '\Installer" Name="' + $cleanup + '" Type="integer" Value="1" KeyPath="yes"/></Component>')
    $refs.Add($cleanup)

    foreach ($file in $payload) {
        $relative = [IO.Path]::GetRelativePath($publish, $file.FullName)
        $label = [IO.Path]::GetDirectoryName($relative)
        if (!$label) { $label = '.' }
        if ($label -ine $entry) { continue }
        $id = Get-StableId $relative.ToLowerInvariant()
        $component = 'Payload_' + $id
        $fileId = if ($relative -ieq $BinaryName) { 'VeilmarkExecutable' } else { 'File_' + $id }
        $guid = Get-StableGuid "$upgrade/file/$($relative.ToLowerInvariant())"
        $null = $content.AppendLine('<Component Id="' + $component + '" Guid="' + $guid + '" Win64="yes">')
        $null = $content.AppendLine('<File Id="' + $fileId + '" Name="' + (Escape-Xml $file.Name) + '" Source="' + (Escape-Xml $file.FullName) + '"/>')
        $null = $content.AppendLine('<RegistryValue Root="HKCU" Key="Software\' + $product + '\Installer" Name="' + $component + '" Type="integer" Value="1" KeyPath="yes"/></Component>')
        $refs.Add($component)
    }
    $null = $content.AppendLine('</DirectoryRef>')
}
$null = $content.AppendLine('<ComponentGroup Id="ApplicationPayload">')
foreach ($id in $refs) { $null = $content.AppendLine('<ComponentRef Id="' + $id + '"/>') }
$null = $content.AppendLine('</ComponentGroup></Fragment></Wix>')

$payloadWxs = Join-Path $build 'Payload.wxs'
Set-Content -LiteralPath $payloadWxs -Value $content.ToString() -Encoding utf8NoBOM
$payloadObj = Join-Path $build 'Payload.wixobj'
$mainObj = Join-Path $build 'Veilmark.wixobj'
$mainWxs = Join-Path $PSScriptRoot 'Veilmark.wxs'
$defines = @(
    "-dProductCode=$(Get-StableGuid "$upgrade/x64/$Version")"
    "-dUpgradeCode=$upgrade"
    "-dProductName=$product"
    "-dPublisher=$Publisher"
    "-dAuthor=$Author"
    "-dContact=$Contact"
    "-dVersion=$Version"
    "-dBinaryName=$BinaryName"
    "-dIconPath=$icon"
    "-dStartComponent=$(Get-StableGuid "$upgrade/start-menu")"
    "-dDesktopComponent=$(Get-StableGuid "$upgrade/desktop")"
)
& $candle -nologo -arch x64 @defines -out $mainObj $mainWxs
if ($LASTEXITCODE) { throw "WiX compilation of installer metadata failed with code $LASTEXITCODE." }
& $candle -nologo -arch x64 -out $payloadObj $payloadWxs
if ($LASTEXITCODE) { throw "WiX compilation of installer payload failed with code $LASTEXITCODE." }
# ICE91 only warns that these deliberately per-user profile files would not be copied in a per-machine install.
& $light -nologo -dcl:high -spdb -sice:ICE91 -out $Destination $mainObj $payloadObj
if ($LASTEXITCODE) { throw "WiX linking failed with code $LASTEXITCODE." }
$built = Get-Item -LiteralPath $Destination
[pscustomobject]@{
    Path = $built.FullName
    Bytes = $built.Length
    Sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $built.FullName).Hash
    ProductCode = Get-StableGuid "$upgrade/x64/$Version"
    UpgradeCode = $upgrade
    Publisher = $Publisher
    Author = $Author
    Scope = 'per-user'
}
