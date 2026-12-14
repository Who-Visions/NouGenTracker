# Register the 11:59 PM nightly Trckr sweep (Windows Task Scheduler). Box clock must be Eastern.
# TRCKR_LANE here must match the live Stop hook's lane on this box (default <hostname>-claude-code).
param([string]$ShardsSrc = 'C:\Users\super\Outpost\NouGen\src', [string]$Lane = '')
$py = (Get-Command python).Source
# Stock Windows Python has no IANA zone data; give the sweep America/New_York.
& $py -m pip install --user --quiet 'tzdata>=2024.1'
$script = Join-Path (Split-Path $PSScriptRoot -Parent) 'workers\trckr\hooks\trckr_nightly_sweep.py'
$logDir = Join-Path $env:USERPROFILE '.claude\trckr'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'nightly-sweep.log'
$laneSet = if ($Lane) { "set TRCKR_LANE=$Lane&& " } else { '' }
$cmd = "/c set NOUGEN_SHARDS_SRC=$ShardsSrc&& $laneSet`"$py`" `"$script`" --hours 26 >> `"$log`" 2>&1"
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument $cmd
$trigger = New-ScheduledTaskTrigger -Daily -At 23:59
Register-ScheduledTask -TaskName 'NouGenTrckrNightlySweep' -Action $action -Trigger $trigger -Force
