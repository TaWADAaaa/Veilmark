function Get-PayloadFile([string]$Path) {
    $root = (Resolve-Path -LiteralPath $Path -ErrorAction Stop).Path
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($root)
    while ($pending.Count) {
        $directory = $pending.Pop()
        foreach ($entry in [IO.DirectoryInfo]::new($directory).EnumerateFileSystemInfos()) {
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "No se admiten enlaces ni uniones en la publicación: $($entry.FullName)"
            }
            if ($entry -is [IO.DirectoryInfo]) {
                if ($entry.Name -notin @('__pycache__', 'test', 'tests', 'downloads')) {
                    $pending.Push($entry.FullName)
                }
                continue
            }
            if ($entry.Extension -in @('.pdb', '.pyc', '.pyo', '.tmp', '.log') -or
                $entry.Name -in @('.DS_Store', 'Thumbs.db', '.gitkeep') -or
                $entry.Name -like 'test_*.py' -or $entry.Name -like '*.test.cjs' -or
                $entry.Name -like '*.test.js') {
                continue
            }
            $entry
        }
    }
}

function Get-PayloadSha256([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    try {
        [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))
    } finally {
        $stream.Dispose()
    }
}
