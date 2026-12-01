[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Path,
    [switch]$SmokePackage
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$msi=(Resolve-Path -LiteralPath $Path).Path
$installer=New-Object -ComObject WindowsInstaller.Installer
$database=$installer.OpenDatabase($msi,0)
function Read-MsiTable([string]$Query,[int]$Columns){
    $view=$database.OpenView($Query)
    try{
        $null=$view.Execute()
        while($record=$view.Fetch()){
            $row=@(for($index=1;$index -le $Columns;$index++){$record.StringData($index)})
            ,$row
        }
    }finally{$null=$view.Close()}
}
$properties=@{}
foreach($row in Read-MsiTable 'SELECT Property, Value FROM Property' 2){$properties[$row[0]]=$row[1]}
$summary=$installer.SummaryInformation($msi,0)
$productName=if($SmokePackage){'Veilmark QA'}else{'Veilmark'}
$wantUpgrade=if($SmokePackage){'c329d802-b16c-4d9e-8d49-d336777fc8bd'}else{'359b524b-13b4-49ea-924e-9d3f56483415'}
if($properties['ProductName'] -cne $productName -or [Guid]$properties['UpgradeCode'] -ne [Guid]$wantUpgrade){
    throw 'Unexpected product identity or UpgradeCode.'
}
if($properties.ContainsKey('ALLUSERS') -or $summary.Property(7) -notmatch '^x64;' -or
    !($summary.Property(15) -band 8)){
    throw 'Expected x64 installation restricted to the current user.'
}
$shortcuts=@(Read-MsiTable 'SELECT Directory_, Target, WkDir FROM Shortcut' 3)
if($shortcuts.Count -ne 2 -or 'DesktopFolder' -notin $shortcuts.ForEach({$_[0]}) -or
    'AppProgramsDirectory' -notin $shortcuts.ForEach({$_[0]}) -or
    @($shortcuts | Where-Object {$_[1] -notmatch '^\[INSTALLFOLDER\][\w.-]+\.exe$' -or $_[2] -ne 'INSTALLFOLDER'}).Count){
    throw 'Desktop and Start menu shortcuts do not target the installed executable.'
}
$files=@(Read-MsiTable 'SELECT FileName FROM File' 1)
$signature=Get-AuthenticodeSignature -LiteralPath $msi
[pscustomobject]@{
    Version=$properties['ProductVersion']; Manufacturer=$properties['Manufacturer']; Author=$summary.Property(4)
    Contact=$properties['ARPCONTACT']; Template=$summary.Property(7); PerUser=$true; PayloadFiles=$files.Count
    Shortcuts=$shortcuts.Count; UpgradeCode=$properties['UpgradeCode']; ProductCode=$properties['ProductCode']
    Signature=$signature.Status.ToString(); Sha256=(Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash
}
