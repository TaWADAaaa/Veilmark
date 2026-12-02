[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Path,
    [string]$Version = '2.0.0',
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
if($properties['ProductName'] -cne $productName -or [Guid]$properties['UpgradeCode'] -ne [Guid]$wantUpgrade -or
    $properties['ProductVersion'] -ne ([version]$Version).ToString(3)){
    throw 'Unexpected product identity or UpgradeCode.'
}
if($properties.ContainsKey('ALLUSERS') -or $summary.Property(7) -notmatch '^x64;' -or
    !($summary.Property(15) -band 8)){
    throw 'Expected x64 installation restricted to the current user.'
}
$directories=@{}
foreach($row in Read-MsiTable 'SELECT `Directory`, `Directory_Parent` FROM `Directory`' 2){$directories[$row[0]]=$row[1]}
if($directories['INSTALLFOLDER'] -ne 'ProgramsDirectory' -or $directories['ProgramsDirectory'] -ne 'LocalAppDataFolder'){
    throw 'Expected installation under the current user Local AppData.'
}
$sequence=@{}
foreach($row in Read-MsiTable 'SELECT `Action`, `Sequence` FROM `InstallExecuteSequence`' 2){$sequence[$row[0]]=[int]$row[1]}
if($sequence['RemoveExistingProducts'] -le $sequence['InstallInitialize'] -or
    $sequence['RemoveExistingProducts'] -ge $sequence['InstallFiles']){
    throw 'Expected the upgrade to remove the prior version inside the install transaction.'
}
$shortcuts=@(Read-MsiTable 'SELECT Directory_, Target, WkDir FROM Shortcut' 3)
if($shortcuts.Count -ne 2 -or 'DesktopFolder' -notin $shortcuts.ForEach({$_[0]}) -or
    'AppProgramsDirectory' -notin $shortcuts.ForEach({$_[0]}) -or
    @($shortcuts | Where-Object {$_[1] -notmatch '^\[INSTALLFOLDER\][\w.-]+\.exe$' -or $_[2] -ne 'INSTALLFOLDER'}).Count){
    throw 'Desktop and Start menu shortcuts do not target the installed executable.'
}
$files=@(Read-MsiTable 'SELECT FileName FROM File' 1)
$media=@(Read-MsiTable 'SELECT `Cabinet`, `LastSequence` FROM `Media` ORDER BY `DiskId`' 2)
$last=0
foreach($row in $media){
    if($row[0] -notmatch '^#[a-z][a-z0-9]+\.cab$' -or [int]$row[1] -le $last){
        throw 'Expected a contiguous set of embedded cabinets.'
    }
    $last=[int]$row[1]
}
if($last -ne $files.Count){
    throw 'The embedded cabinets do not account for all files.'
}
$signature=Get-AuthenticodeSignature -LiteralPath $msi
[pscustomobject]@{
    Version=$properties['ProductVersion']; Manufacturer=$properties['Manufacturer']; Author=$summary.Property(4)
    Contact=$properties['ARPCONTACT']; Template=$summary.Property(7); PerUser=$true; PayloadFiles=$files.Count
    Shortcuts=$shortcuts.Count; Cabinets=$media.Count; UpgradeCode=$properties['UpgradeCode']; ProductCode=$properties['ProductCode']
    Signature=$signature.Status.ToString(); Sha256=(Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash
}
