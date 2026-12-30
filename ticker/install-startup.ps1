# Start the ticker every time you sign in to Windows. Undo with: .\install-startup.ps1 -Remove
param([switch]$Remove)
$name = 'NouGen Trckr Ticker'
if ($Remove) { Unregister-ScheduledTask -TaskName $name -Confirm:$false; return }
$exe = Join-Path $PSScriptRoot 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $exe)) { throw 'Run npm install in this folder first.' }
$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute $exe -Argument ('"{0}"' -f $PSScriptRoot) -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$who = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
# no time limit (the default ends a task after three days) and keep running on battery
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $who -Settings $settings -Force | Out-Null
Write-Host "'$name' starts at sign-in."
