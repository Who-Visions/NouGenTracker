# Export and publish this machine's usage dailies (Windows port of the POSIX
# ~/.nougen/bin/tracker_daily_publish.sh).
#
# Without a scheduler every daily was exported by hand from a Claude session,
# so nothing was published after the last one ran. Scheduled every 4h by the
# NouGen-TrackerDaily task.
#
# The commit is made with this box's own git identity (user.name/user.email);
# the machine name travels in the commit message.
#
# Order matters: rebase BEFORE exporting so the export lands on current
# origin/main. Only yesterday..today are exported -- archived days are never
# regenerated (an aged day re-reads a pruned corpus and undercounts).
$ErrorActionPreference = 'Continue'
$env:PYTHONIOENCODING = 'utf-8'

$Log = Join-Path $env:USERPROFILE '.nougen\logs\tracker_daily.log'
New-Item -ItemType Directory -Force (Split-Path $Log) | Out-Null
function Say($m) { Add-Content -Path $Log -Encoding utf8 -Value ("{0} {1}" -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $m) }
# Single-instance lock: two overlapping runs export into the same clone and one fails.
$LockPath = Join-Path $env:USERPROFILE '.nougen\logs\tracker_daily.lock'
$LockStaleMin = [int]($env:NOUGEN_TRACKER_LOCK_STALE_MIN, 60 | Where-Object { $_ } | Select-Object -First 1)
# Atomic acquire, handle HELD for the whole run: FileMode.CreateNew fails if
# the file already exists, so two publishers starting together cannot both
# take the lock (the old Test-Path then Set-Content had a TOCTOU race), and
# a held handle means a stale-cleanup cannot delete a live holder's lock
# either. On collision, honor a fresh lock and clear + retry once past a
# stale one.
$LockStream = $null
$LockAcquired = $false
for ($attempt = 0; ($attempt -lt 2) -and (-not $LockAcquired); $attempt++) {
  try {
    $LockStream = [System.IO.File]::Open($LockPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    $LockBytes = [System.Text.Encoding]::UTF8.GetBytes("$PID")
    $LockStream.Write($LockBytes, 0, $LockBytes.Length)
    $LockStream.Flush()
    $LockAcquired = $true
  } catch [System.IO.IOException] {
    if ($LockStream) { $LockStream.Dispose(); $LockStream = $null }
    if (-not (Test-Path $LockPath)) { throw }
    $age = ((Get-Date) - (Get-Item $LockPath).LastWriteTime).TotalMinutes
    if ($age -lt $LockStaleMin) { Say ("SKIP: another publish run holds the lock ({0:N0} min old)" -f $age); exit 0 }
    Say ("stale lock ({0:N0} min) removed" -f $age)
    Remove-Item -Force -ErrorAction SilentlyContinue $LockPath
  }
}
if (-not $LockAcquired) { Say 'SKIP: could not acquire the lock'; exit 0 }
function Quit([int]$code) { if ($LockStream) { $LockStream.Dispose() }; Remove-Item -Force -ErrorAction SilentlyContinue $LockPath; exit $code }
trap { if ($LockStream) { $LockStream.Dispose() }; Remove-Item -Force -ErrorAction SilentlyContinue $LockPath; break }

# Resolve the clone through the NouGen mesh instead of hardcoding one box's layout:
# NOUGENTRACKER_DIR, the dedicated clean clone, NOUGEN_TRACKER_DIR, mesh.json repos.tracker,
# NOUGEN_REPOS_DIR\NouGenTracker, the checkout this script sits in, then the managed clones.
$NougenRoot = if ($env:NOUGEN_ROOT) { $env:NOUGEN_ROOT } else { Join-Path $env:USERPROFILE '.nougen' }
$MeshFile = if ($env:NOUGEN_MESH_FILE) { $env:NOUGEN_MESH_FILE } else { Join-Path $NougenRoot 'mesh.json' }
$MeshRepo = $null
if (Test-Path $MeshFile) {
  try { $r = (Get-Content -Raw $MeshFile | ConvertFrom-Json).repos.tracker; $MeshRepo = if ($r -is [string]) { $r } else { $r.path } } catch { }
}
$Candidates = @(
  "$NougenRoot\tracker-publish",   # dedicated clean clone first: work clones carry uncommitted edits that block publishing
  $env:NOUGEN_TRACKER_DIR,
  $MeshRepo,
  $(if ($env:NOUGEN_REPOS_DIR) { Join-Path $env:NOUGEN_REPOS_DIR 'NouGenTracker' }),
  $(if ($PSScriptRoot) { Split-Path $PSScriptRoot -Parent }),
  "$NougenRoot\nougentracker-live-safe",
  "$NougenRoot\tracker") | Where-Object { $_ }
$Repo = $env:NOUGENTRACKER_DIR
if (-not ($Repo -and (Test-Path "$Repo\.git"))) { $Repo = $Candidates | Where-Object { Test-Path "$_\.git" } | Select-Object -First 1 }
if (-not $Repo) { Say 'FATAL no tracker clone found'; Quit 1 }
Set-Location $Repo

$Py = @("$env:LOCALAPPDATA\Programs\Python\Python311\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python313\python.exe",
        "C:\Python311\python.exe", "C:\Python312\python.exe", "C:\Python313\python.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $Py) { Say 'FATAL no real python.exe (WindowsApps alias does not run under Task Scheduler)'; Quit 1 }

$Machine = (& $Py -c "import fleet_dailies as f; print(f.resolve_machine())" 2>$null | Select-Object -Last 1)
if (-not $Machine) { Say 'FATAL could not resolve machine name'; Quit 1 }

git fetch -q origin main 2>$null
if ($LASTEXITCODE -ne 0) { Say 'SKIP: fetch failed (offline?)'; Quit 0 }

# Refuse only on dirt that COLLIDES with incoming commits, not on any dirt.
$Dirty = @(git status --porcelain -- . | Where-Object { $_ -notmatch '^\?\? ' } | ForEach-Object { ($_.Substring(3) -split ' -> ')[-1] })
if ($Dirty.Count) {
  $Incoming = @(git diff --name-only HEAD origin/main)
  $Collide = @($Dirty | Where-Object { $Incoming -contains $_ })
  if ($Collide.Count) { Say ("SKIP: uncommitted work COLLIDES with incoming commits: " + ($Collide -join ' ')); Quit 0 }
}

$Behind = [int](git rev-list --count HEAD..origin/main)
if ($Behind -gt 0) {
  git rebase -q --autostash origin/main 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { git rebase --abort 2>$null | Out-Null; Say "SKIP: rebase onto origin/main failed ($Behind behind) -- needs a human"; Quit 0 }
  Say "rebased $Behind commit(s) onto origin/main"
}

$Yday  = (Get-Date).AddDays(-1).ToString('yyyy-MM-dd')
$Today = (Get-Date).ToString('yyyy-MM-dd')
& $Py token_tracker.py --start $Yday --end $Today --export *> $null
if ($LASTEXITCODE -ne 0) { Say "FAIL: export errored for $Yday..$Today"; Quit 1 }

if (-not (git status --porcelain -- "dailies/$Machine")) { Say "no change ($Yday..$Today)"; Quit 0 }

git add -- "dailies/$Machine" 2>$null
git commit -q -m "dailies($Machine): scheduled export $Yday..$Today" -m "Machine: $Machine`nAgent: tracker-daily-publish" 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { Say 'FAIL: commit failed (set git user.name and user.email on this box)'; exit 1 }

foreach ($attempt in 1, 2) {
  git push -q origin HEAD:main 2>$null
  if ($LASTEXITCODE -eq 0) { Say "published $Yday..$Today (attempt $attempt) from $Repo"; Quit 0 }
  git fetch -q origin main 2>$null
  git rebase -q --autostash origin/main 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { git rebase --abort 2>$null | Out-Null; break }
}
Say 'FAIL: push rejected twice -- commit is local, needs a human'
Quit 1
