# Shows a Windows desktop notification. Used by the n8n workflow ("Show Notification" node).
# Usage: powershell -File notify.ps1 -Title "Done" -Message "report.pdf was summarized"
param(
  [Parameter(Mandatory = $true)][string]$Title,
  [string]$Message = ''
)
$ErrorActionPreference = 'Stop'

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

$escape = { param($s) [System.Security.SecurityElement]::Escape($s) }
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$(& $escape $Title)</text><text>$(& $escape $Message)</text></binding></visual></toast>")

# Notifications are shown under Windows PowerShell's app ID, which is registered on every Windows 10/11 PC.
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
