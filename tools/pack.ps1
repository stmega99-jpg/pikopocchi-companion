# 別の PC へ持っていく zip を作る。鍵（.env）と会話の記憶（data）は入れない。
# Mac でも開けるように、zip の中の区切りは / にする（Compress-Archive は \ で入れるので、Mac で開くとフォルダが崩れる）。
# 使い方：companion-base で  powershell -ExecutionPolicy Bypass -File tools\pack.ps1
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path (Split-Path -Parent $root) "companion-base_portable.zip"
$skip = @(".env", "data", "node_modules", "mascot.blend", "mascot.blend1")

if (Test-Path $out) { Remove-Item -LiteralPath $out }
$zip = [System.IO.Compression.ZipFile]::Open($out, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    Get-ChildItem -Path $root -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($root.Length + 1)
        if ($rel.Split([IO.Path]::DirectorySeparatorChar) | Where-Object { $skip -contains $_ }) { return }
        $name = "companion-base/" + $rel.Replace([IO.Path]::DirectorySeparatorChar, "/")
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $name)
    }
} finally {
    $zip.Dispose()
}
Write-Host "done: $out"
