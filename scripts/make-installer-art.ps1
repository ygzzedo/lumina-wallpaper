# Generates the installer artwork (NSIS sidebar 164x314 and header 150x57, 24-bit BMP) and license.txt.
Add-Type -AssemblyName System.Drawing
$build = Join-Path $PSScriptRoot '..\build'
New-Item -ItemType Directory -Force $build | Out-Null

function Draw-Mark($g, [float]$x, [float]$y, [float]$s, $accent) {
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 110, 116, 124)), ([float]($s * 0.09))
  $g.DrawRectangle($pen, $x, $y + $s * 0.18, $s * 0.6, $s * 0.6)
  $g.FillRectangle((New-Object System.Drawing.SolidBrush $accent), $x + $s * 0.22, $y, $s * 0.6, $s * 0.6)
}

$accent = [System.Drawing.Color]::FromArgb(255, 61, 139, 253)
$bg = [System.Drawing.Color]::FromArgb(255, 18, 19, 20)
$text = [System.Drawing.Color]::FromArgb(255, 231, 232, 234)
$muted = [System.Drawing.Color]::FromArgb(255, 140, 146, 154)

# Sidebar (welcome / finish pages)
$side = New-Object System.Drawing.Bitmap 164, 314, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
$g = [System.Drawing.Graphics]::FromImage($side)
$g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAliasGridFit'
$g.Clear($bg)
$g.FillRectangle((New-Object System.Drawing.SolidBrush $accent), 0, 0, 4, 314)
Draw-Mark $g 22 34 30 $accent
$g.DrawString('LUMINA', (New-Object System.Drawing.Font 'Segoe UI', 13, ([System.Drawing.FontStyle]::Bold)), (New-Object System.Drawing.SolidBrush $text), 18, 76)
$g.DrawString("Wallpapers animados`npara Windows", (New-Object System.Drawing.Font 'Segoe UI', 8.5), (New-Object System.Drawing.SolidBrush $muted), 20, 104)
$g.DrawLine((New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 50, 54, 59))), 20, 262, 144, 262)
$g.DrawString('Criado e mantido por', (New-Object System.Drawing.Font 'Segoe UI', 7.5), (New-Object System.Drawing.SolidBrush $muted), 20, 270)
$g.DrawString('Ygor Azevedo', (New-Object System.Drawing.Font 'Segoe UI', 9, ([System.Drawing.FontStyle]::Bold)), (New-Object System.Drawing.SolidBrush $text), 20, 284)
$g.Dispose()
$side.Save((Join-Path $build 'installerSidebar.bmp'), [System.Drawing.Imaging.ImageFormat]::Bmp)

# Header (inner pages)
$head = New-Object System.Drawing.Bitmap 150, 57, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
$g = [System.Drawing.Graphics]::FromImage($head)
$g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAliasGridFit'
$g.Clear([System.Drawing.Color]::White)
Draw-Mark $g 14 16 24 $accent
$g.DrawString('LUMINA', (New-Object System.Drawing.Font 'Segoe UI', 11, ([System.Drawing.FontStyle]::Bold)), (New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 26, 27, 29))), 46, 18)
$g.Dispose()
$head.Save((Join-Path $build 'installerHeader.bmp'), [System.Drawing.Imaging.ImageFormat]::Bmp)
"art ok"
