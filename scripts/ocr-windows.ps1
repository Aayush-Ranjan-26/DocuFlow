# Prints the text of an image or a scanned PDF using the OCR engine built into Windows 10/11 (no install needed).
# Called by scripts/docuflow.js on Windows; macOS, Linux and Docker use Tesseract instead.
#
# Usage: powershell -File ocr-windows.ps1 -Path "C:\docs\scan.pdf" [-MaxPages 30]
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [int]$MaxPages = 30
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# ---- OCR with the Windows built-in engine (Windows.Media.Ocr) ----
function Initialize-Ocr {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $script:asTaskOp = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
  $script:asTaskAction = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
  [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
  $script:engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $script:engine) { throw 'Windows OCR is not available: add a language with OCR support in Settings > Time & language.' }
}
# Windows APIs are asynchronous; these wait for the result.
function Wait-Op($operation, [Type]$type) {
  $task = $script:asTaskOp.MakeGenericMethod($type).Invoke($null, @($operation))
  $task.Wait(-1) | Out-Null
  $task.Result
}
function Wait-Action($action) { $script:asTaskAction.Invoke($null, @($action)).Wait(-1) | Out-Null }

function Get-OcrLines($stream) {
  $decoder = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Wait-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Wait-Op ($script:engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $result.Lines | ForEach-Object { $_.Text }
}

function Get-OcrText([string]$file) {
  Initialize-Ocr
  $storageFile = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($file)) ([Windows.Storage.StorageFile])
  if ([System.IO.Path]::GetExtension($file).ToLower() -ne '.pdf') {
    $stream = Wait-Op ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    return Get-OcrLines $stream
  }
  $pdf = Wait-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($storageFile)) ([Windows.Data.Pdf.PdfDocument])
  $pages = [Math]::Min([int]$pdf.PageCount, $MaxPages)
  for ($i = 0; $i -lt $pages; $i++) {
    $page = $pdf.GetPage($i)
    $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $options.DestinationWidth = 2000   # render large enough for OCR to read small print
    $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    Wait-Action ($page.RenderToStreamAsync($stream, $options))
    "--- Page $($i + 1) ---"
    Get-OcrLines $stream
    $page.Dispose()
  }
  if ($pdf.PageCount -gt $MaxPages) { "(only the first $MaxPages of $($pdf.PageCount) pages were read)" }
}

if (-not (Test-Path -LiteralPath $Path)) { throw "File not found: $Path" }
[Console]::Write((@(Get-OcrText ((Resolve-Path -LiteralPath $Path).Path)) -join [Environment]::NewLine))
