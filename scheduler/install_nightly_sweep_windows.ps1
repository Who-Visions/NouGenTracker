# Register the 11:59 PM nightly Trckr sweep (Windows Task Scheduler). Box clock must be Eastern.
$py = (Get-Command python).Source
$script = Join-Path (Split-Path $PSScriptRoot -Parent) 'workers\trckr\hooks\trckr_nightly_sweep.py'
$action = New-ScheduledTaskAction -Execute $py -Argument "`"$script`" --hours 26"
$trigger = New-ScheduledTaskTrigger -Daily -At 23:59
Register-ScheduledTask -TaskName 'NouGenTrckrNightlySweep' -Action $action -Trigger $trigger -Force
