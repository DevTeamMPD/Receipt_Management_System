# Receipt Desk - register the JST worker in Windows Task Scheduler.
# Starts at logon of the current user and restarts every minute if it stops.
# Run from any folder:  powershell -ExecutionPolicy Bypass -File worker\scripts\register_task.ps1
# Remove:               Unregister-ScheduledTask -TaskName ReceiptDesk_JstWorker -Confirm:$false
$ErrorActionPreference = 'Stop'
$workerDir = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $workerDir '.env'))) { throw "Missing $workerDir\.env (copy .env.example and fill it in first)" }
if (-not (Test-Path (Join-Path $workerDir 'node_modules'))) { throw "Run 'npm ci' in $workerDir first" }
$node = (Get-Command node).Source
$action = New-ScheduledTaskAction -Execute $node -Argument '--env-file=.env src/main.js' -WorkingDirectory $workerDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'ReceiptDesk_JstWorker' -Action $action -Trigger $trigger -Settings $settings -Description 'Receipt Desk: enter queued orders into JST POS' -Force | Out-Null
Write-Host 'Registered ReceiptDesk_JstWorker.'
Write-Host 'Start now:  Start-ScheduledTask -TaskName ReceiptDesk_JstWorker'
Write-Host "Logs:       $workerDir\logs\"
