[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][string]$PublishDir,
    [string]$Version = '2.0.0',
    [switch]$KeepImage,
    [switch]$SmokePackage
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'Payload.ps1')
$msi=(Resolve-Path -LiteralPath $Path).Path
$publish=(Resolve-Path -LiteralPath $PublishDir).Path
$check=& (Join-Path $PSScriptRoot 'Inspect.ps1') -Path $msi -Version $Version -SmokePackage:$SmokePackage
$product=if($SmokePackage){'Veilmark QA'}else{'Veilmark'}
$run=Join-Path $PSScriptRoot ('verify\image-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $run | Out-Null
$temp=[IO.Path]::TrimEndingDirectorySeparator((Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path)
$image=Join-Path $temp ('veilmark-msi-'+[Guid]::NewGuid().ToString('N').Substring(0,12))
$log=Join-Path $run 'extract.log'
New-Item -ItemType Directory -Path $image | Out-Null
try {
    $process=Start-Process -FilePath (Join-Path $env:Windir 'System32\msiexec.exe') -ArgumentList @('/a',
        ('"'+$msi+'"'),'/qn','/norestart',('TARGETDIR="'+$image+'"'),'/L*V',('"'+$log+'"')) -WindowStyle Hidden -Wait -PassThru
    if($process.ExitCode){throw "Administrative extraction failed with code $($process.ExitCode). See $log"}
    $extract=Join-Path $image "Programs\$product"
    $expected=@(Get-PayloadFile $publish | Sort-Object FullName)
    $actual=@(Get-ChildItem -LiteralPath $extract -Recurse -Force -File)
    if($expected.Count -ne $actual.Count -or $check.PayloadFiles -ne $expected.Count){throw 'The staged and packaged file counts differ.'}
    $details=foreach($file in $expected){
        $relative=[IO.Path]::GetRelativePath($publish,$file.FullName)
        $packed=Join-Path $extract $relative
        $hash=Get-PayloadSha256 $file.FullName
        if((Get-PayloadSha256 $packed) -ne $hash){throw "Payload bytes differ: $relative"}
        [pscustomobject]@{Name=$relative; Bytes=$file.Length; Sha256=$hash}
    }
    $summary=[pscustomobject]@{
        Package=$check
        FileHashes=@($details)
        AdministrativeExtraction=$true
        InstalledCurrentProfile=$false
        ImagePath=if($KeepImage){$extract}else{$null}
    }
    $summary | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $run 'result.json') -Encoding utf8NoBOM
    $summary
} finally {
    if (!$KeepImage -and (Test-Path -LiteralPath $image -PathType Container)) {
        $resolved = (Resolve-Path -LiteralPath $image).Path
        if ((Split-Path -Parent $resolved) -ine $temp -or (Split-Path -Leaf $resolved) -notmatch '^veilmark-msi-[a-f0-9]{12}$') {
            throw 'The administrative image path is invalid.'
        }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
