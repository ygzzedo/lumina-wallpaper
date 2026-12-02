# Generates assets/icon.png (256), assets/tray.png (32) and assets/icon.ico from code.
Add-Type -AssemblyName System.Drawing
$assets = Join-Path $PSScriptRoot '..\assets'
New-Item -ItemType Directory -Force $assets | Out-Null

function New-Icon([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::Transparent)
  $r = [float]($size * 0.22)
  $s = [float]($size - 1)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddArc(0, 0, $r * 2, $r * 2, 180, 90)
  $path.AddArc($s - $r * 2, 0, $r * 2, $r * 2, 270, 90)
  $path.AddArc($s - $r * 2, $s - $r * 2, $r * 2, $r * 2, 0, 90)
  $path.AddArc(0, $s - $r * 2, $r * 2, $r * 2, 90, 90)
  $path.CloseFigure()
  $rect = New-Object System.Drawing.RectangleF 0, 0, $size, $size
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(255, 76, 141, 255)), ([System.Drawing.Color]::FromArgb(255, 255, 122, 182)), 45
  $blend = New-Object System.Drawing.Drawing2D.ColorBlend 3
  $blend.Colors = @([System.Drawing.Color]::FromArgb(255, 76, 141, 255), [System.Drawing.Color]::FromArgb(255, 155, 107, 255), [System.Drawing.Color]::FromArgb(255, 255, 122, 182))
  $blend.Positions = @([float]0, [float]0.55, [float]1)
  $brush.InterpolationColors = $blend
  $g.FillPath($brush, $path)
  # mountains
  $white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(235, 255, 255, 255))
  $soft = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(130, 255, 255, 255))
  $u = $size / 32.0
  $g.SetClip($path)
  $g.FillPolygon($soft, [System.Drawing.PointF[]]@(
    (New-Object System.Drawing.PointF (2 * $u), (26 * $u)), (New-Object System.Drawing.PointF (11 * $u), (15 * $u)),
    (New-Object System.Drawing.PointF (17 * $u), (21 * $u)), (New-Object System.Drawing.PointF (17 * $u), (32 * $u)), (New-Object System.Drawing.PointF (2 * $u), (32 * $u))))
  $g.FillPolygon($white, [System.Drawing.PointF[]]@(
    (New-Object System.Drawing.PointF (8 * $u), (32 * $u)), (New-Object System.Drawing.PointF (20 * $u), (13 * $u)),
    (New-Object System.Drawing.PointF (32 * $u), (27 * $u)), (New-Object System.Drawing.PointF (32 * $u), (32 * $u))))
  $g.ResetClip()
  # sun
  $g.FillEllipse($white, [float](20 * $u), [float](5 * $u), [float](6 * $u), [float](6 * $u))
  $g.Dispose()
  return $bmp
}

$big = New-Icon 256
$big.Save((Join-Path $assets 'icon.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$tray = New-Icon 32
$tray.Save((Join-Path $assets 'tray.png'), [System.Drawing.Imaging.ImageFormat]::Png)

# ICO containing a single 256px PNG image (supported since Vista).
$ms = New-Object System.IO.MemoryStream
$big.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$png = $ms.ToArray()
$fs = [System.IO.File]::Create((Join-Path $assets 'icon.ico'))
$w = New-Object System.IO.BinaryWriter $fs
$w.Write([UInt16]0); $w.Write([UInt16]1); $w.Write([UInt16]1)
$w.Write([Byte]0); $w.Write([Byte]0); $w.Write([Byte]0); $w.Write([Byte]0)
$w.Write([UInt16]1); $w.Write([UInt16]32); $w.Write([UInt32]$png.Length); $w.Write([UInt32]22)
$w.Write($png)
$w.Close()
"icons ok"
