[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][string]$PublishDir,
    [switch]$SmokePackage
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$msi=(Resolve-Path -LiteralPath $Path).Path
$publish=(Resolve-Path -LiteralPath $PublishDir).Path
$check=& (Join-Path $PSScriptRoot 'Inspect.ps1') -Path $msi -SmokePackage:$SmokePackage
$product=if($SmokePackage){'Veilmark QA'}else{'Veilmark'}
$run=Join-Path $PSScriptRoot ('verify\image-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $run | Out-Null
$image=Join-Path $run 'administrative'
$log=Join-Path $run 'extract.log'
New-Item -ItemType Directory -Path $image | Out-Null
$process=Start-Process -FilePath (Join-Path $env:Windir 'System32\msiexec.exe') -ArgumentList @('/a',
    ('"'+$msi+'"'),'/qn','/norestart',('TARGETDIR="'+$image+'"'),'/L*V',('"'+$log+'"')) -WindowStyle Hidden -Wait -PassThru
if($process.ExitCode){throw "Administrative extraction failed with code $($process.ExitCode). See $log"}
$extract=Join-Path $image "Programs\$product"
$expected=@(Get-ChildItem -LiteralPath $publish -Recurse -Force -File | Where-Object {
    $_.Extension -notin @('.pdb','.tmp','.log') -and $_.Name -notin @('.DS_Store','Thumbs.db')
})
$actual=@(Get-ChildItem -LiteralPath $extract -Recurse -Force -File)
if($expected.Count -ne $actual.Count -or $check.PayloadFiles -ne $expected.Count){throw 'The staged and packaged file counts differ.'}
$details=foreach($file in $expected){
    $relative=[IO.Path]::GetRelativePath($publish,$file.FullName)
    $packed=Join-Path $extract $relative
    $hash=(Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
    if((Get-FileHash -LiteralPath $packed -Algorithm SHA256).Hash -ne $hash){throw "Payload bytes differ: $relative"}
    [pscustomobject]@{Name=$relative; Bytes=$file.Length; Sha256=$hash}
}
$summary=[pscustomobject]@{
    Package=$check
    FileHashes=@($details)
    AdministrativeExtraction=$true
    InstalledCurrentProfile=$false
}
$summary | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $run 'result.json') -Encoding utf8NoBOM
$summary
