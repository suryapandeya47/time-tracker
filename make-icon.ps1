# Draws the app icon (green stopwatch) and writes icon.ico with sizes 16-256 px.
# Run:  powershell -ExecutionPolicy Bypass -File make-icon.ps1
Add-Type -AssemblyName System.Drawing

$sizes = 16, 24, 32, 48, 64, 128, 256
$green = [System.Drawing.Color]::FromArgb(255, 22, 163, 74)
$dark  = [System.Drawing.Color]::FromArgb(255, 21, 128, 61)
$white = [System.Drawing.Color]::White
$pngs  = @()

foreach ($s in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap $s, $s, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $u = $s / 32.0                                  # drawn on a 32-unit grid

  # crown button on top of the stopwatch (skipped at 16 px, too small to read)
  if ($s -ge 24) {
    $b = New-Object System.Drawing.SolidBrush $dark
    $g.FillRectangle($b, [float](13.5*$u), [float](0.5*$u), [float](5*$u), [float](3.5*$u))
    $b.Dispose()
  }
  # green body
  $top = if ($s -ge 24) { 3.5 } else { 1 }
  $d = 31 - $top
  $cx = 16; $cy = $top + $d/2
  $b = New-Object System.Drawing.SolidBrush $green
  $g.FillEllipse($b, [float]((16 - $d/2)*$u), [float]($top*$u), [float]($d*$u), [float]($d*$u))
  $b.Dispose()
  # white ring
  $ringW = [Math]::Max(1.0, 2.2*$u)
  $r = $d/2 - 4
  $p = New-Object System.Drawing.Pen $white, ([float]$ringW)
  $g.DrawEllipse($p, [float](($cx-$r)*$u), [float](($cy-$r)*$u), [float](2*$r*$u), [float](2*$r*$u))
  $p.Dispose()
  # hands: 12 o'clock and 2 o'clock
  $handW = [Math]::Max(1.3, 2.6*$u)
  $p = New-Object System.Drawing.Pen $white, ([float]$handW)
  $p.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $p.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($p, [float]($cx*$u), [float]($cy*$u), [float]($cx*$u), [float](($cy - $r*0.68)*$u))
  $g.DrawLine($p, [float]($cx*$u), [float]($cy*$u), [float](($cx + $r*0.55)*$u), [float](($cy - $r*0.32)*$u))
  $p.Dispose()

  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngs += ,@($s, $ms.ToArray())
  if ($s -eq 256) { $bmp.Save((Join-Path $PSScriptRoot 'icon.png'), [System.Drawing.Imaging.ImageFormat]::Png) }
  $g.Dispose(); $bmp.Dispose(); $ms.Dispose()
}

# ICO container with PNG-compressed entries
$out = New-Object System.IO.MemoryStream
$w = New-Object System.IO.BinaryWriter $out
$w.Write([UInt16]0); $w.Write([UInt16]1); $w.Write([UInt16]$pngs.Count)
$offset = 6 + 16 * $pngs.Count
foreach ($e in $pngs) {
  $s = $e[0]; $data = $e[1]
  $dim = if ($s -ge 256) { 0 } else { $s }
  $w.Write([Byte]$dim); $w.Write([Byte]$dim); $w.Write([Byte]0); $w.Write([Byte]0)
  $w.Write([UInt16]1); $w.Write([UInt16]32)
  $w.Write([UInt32]$data.Length); $w.Write([UInt32]$offset)
  $offset += $data.Length
}
foreach ($e in $pngs) { $w.Write([byte[]]$e[1]) }
$w.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $PSScriptRoot 'icon.ico'), $out.ToArray())
"Wrote icon.ico ($($pngs.Count) sizes) and icon.png"
