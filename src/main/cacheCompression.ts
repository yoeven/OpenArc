import { app, powerMonitor } from 'electron'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Compresses generated code and offline website files with APFS. Reads stay transparent.
 * Both wait for OpenArc to quit. Generated code is also compressed while nobody is using the Mac: Chromium checks it against
 * the script it came from and compiles again if an entry is lost. A lost write to offline files would break a website.
 * Chromium opens cache entries for writing, which expands them, so only files left alone for a while are worth it.
 * The HTTP cache arrives compressed, and website databases already compress their own tables.
 */

const LABEL = 'openarc-compress-caches'
const IDLE_DAYS = 2
const AWAY_SECONDS = 300

// Arguments: the browser's process ID, its data folder, the idle days and "live" to work beside the browser. A file is replaced by one rename after its copy matches,
// so stopping this at any point leaves every file whole. The folder's date has to survive: Chromium rebuilds the index of a changed cache.
export const COMPRESS_SCRIPT = `
setopt null_glob
zmodload zsh/stat zsh/files || exit 1
main=$1 root=$2 days=$3 live=$4 stage=$2/.compressing stamp=$2/.compressed\${4:+-live}
finish() { rm -rf -- "$stage" "$root/compress.pid"; exit $1 }
running() { kill -0 $main 2>/dev/null || [[ -L $root/SingletonLock ]] || [[ "$(ps -axww -o command=)" == *"--user-data-dir=$root"* ]] }
if [[ -z $live ]]; then
  for ((i = 0; i < 300; i++)); do running || break; sleep 0.2; done
  running && finish 1
fi
rm -rf -- "$stage"; mkdir -m 700 -- "$stage" || finish 1
touch -t "$(date -v-\${days}d +%Y%m%d%H%M.%S)" "$stage/cutoff"
since=(); [[ -f $stamp ]] && since=(-newer "$stamp")
compress() {
  local folder=$1 file copy i open=; shift
  local -a files=("$@") before
  local -A a b left right
  # The browser can delete an entry at any point in between.
  for file in $files; do a=(); zstat -H a "$file" 2>/dev/null; before+=("$a[inode] $a[size] $a[mtime] $a[ctime]"); done
  rm -rf -- "$stage/files"; mkdir -- "$stage/files"
  ditto --noclone --hfsCompression $files "$stage/files" 2>/dev/null
  (cd -- "$folder" && cksum -- \${files:t}) 2>/dev/null | while IFS= read -r i; do left[\${i#* * }]=$i; done
  (cd -- "$stage/files" && cksum -- \${files:t}) 2>/dev/null | while IFS= read -r i; do right[\${i#* * }]=$i; done
  if [[ -n $live ]]; then
    open=$(lsof -nPw -p $main -Fn)$'\\n'
    [[ $open == *$'\\n'n/* ]] || finish 1
  fi
  touch -r "$folder" "$stage/date"
  for ((i = 1; i <= $#files; i++)); do
    file=$files[i] copy=$stage/files/\${files[i]:t}
    [[ -z $live && -L $root/SingletonLock ]] && finish 1
    [[ $open == *$'\\n'"n$file"$'\\n'* ]] && continue
    [[ -n $left[$file:t] && $left[$file:t] == $right[$file:t] ]] || continue
    zstat -H a "$file" 2>/dev/null && zstat -H b "$copy" || continue
    [[ $before[i] == "$a[inode] $a[size] $a[mtime] $a[ctime]" && $a[nlink] == 1 && $b[mtime] == $a[mtime] && $b[mode] == $a[mode] ]] || continue
    (( b[blocks] < a[blocks] )) && zf_mv -f -- "$copy" "$file"
  done
  touch -r "$stage/date" "$folder"
}
stores=("$root/Code Cache" "$root"/Partitions/*/Code\\ Cache)
[[ -z $live ]] && stores+=("$root"/Partitions/*/Service\\ Worker/{CacheStorage,ScriptCache})
for store in $stores; do
  [[ -d $store && ! -L $store ]] || continue
  find "$store" -type d ! -name index-dir -print0 | while IFS= read -r -d '' folder; do
    files=("\${(@0)$(find "$folder" -maxdepth 1 -type f -name '*_[01]' -size +4096c -links 1 ! -flags +compressed ! -newer "$stage/cutoff" $since -print0)}")
    files=(\${files:#})
    while (( $#files )); do
      compress "$folder" $files[1,200]
      files=($files[201,-1])
    done
  done
done
# The next run skips what this one already looked at, including files that don't shrink.
zf_mv -f -- "$stage/cutoff" "$stamp"
finish 0
`

const pidFile = (): string => join(app.getPath('userData'), 'compress.pid')

const supported = (): boolean => process.platform === 'darwin' && app.isPackaged && !['oa-isolated-test', 'oa-visible-test', 'use-mock-keychain'].some(flag => app.commandLine.hasSwitch(flag))

function start(...mode: string[]): ChildProcess | undefined {
  try {
    const child = spawn('/usr/sbin/taskpolicy', ['-b', '/bin/zsh', '-f', '-c', COMPRESS_SCRIPT, LABEL, String(process.pid), app.getPath('userData'), String(IDLE_DAYS), ...mode], { cwd: '/', detached: true, stdio: 'ignore' })
    child.on('error', () => undefined)
    child.unref()
    if (!child.pid) return
    writeFileSync(pidFile(), String(child.pid), { mode: 0o600 })
    return child
  } catch {
    console.warn('Caches could not be compressed')
    return
  }
}

/** Call once the browser can no longer cancel quitting. */
export function compressCachesAfterQuit(): void {
  if (!supported()) return
  stopCompressingCaches()
  start()
}

const away = (): boolean => !powerMonitor.onBatteryPower && powerMonitor.getSystemIdleTime() >= AWAY_SECONDS

// The script dates this file with its cutoff, so it is already IDLE_DAYS old when a run finishes.
function ranToday(): boolean {
  try {
    return Date.now() - statSync(join(app.getPath('userData'), '.compressed-live')).mtimeMs < (IDLE_DAYS + 1) * 86_400_000
  } catch {
    return false
  }
}

/** Compresses generated code once a day while the Mac is plugged in and unused. Call when the app is ready. */
export function compressCachesWhenAway(): void {
  if (!supported()) return
  let working = false
  setInterval(() => {
    if (working || ranToday() || !away()) return
    const child = start('live')
    if (!child) return
    working = true
    const watch = setInterval(() => {
      if (away()) return
      clearInterval(watch)
      try { process.kill(-child.pid!, 'SIGKILL') } catch { /* it has just finished */ }
    }, 2_000)
    child.once('exit', () => {
      clearInterval(watch)
      working = false
      removeLeftovers()
    })
  }, 60_000)
}

// Copies left by a stopped run would outlive clearing the browsing data they came from.
function removeLeftovers(): void {
  rmSync(pidFile(), { force: true })
  try { rmSync(join(app.getPath('userData'), '.compressing'), { recursive: true, force: true, maxRetries: 2 }) } catch { /* the next run removes it */ }
}

/** Profiles must not open while their files are being replaced. Needs the instance lock. */
export function stopCompressingCaches(): void {
  let pid: number
  try {
    pid = Number(readFileSync(pidFile(), 'utf8'))
  } catch {
    return
  }
  const command = (): string => {
    try {
      return execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      return ''
    }
  }
  if (Number.isSafeInteger(pid) && pid > 1 && command().includes(LABEL)) {
    // The script leads its own process group, which includes the copy in progress.
    try { process.kill(-pid, 'SIGKILL') } catch { /* it has just finished */ }
    for (let i = 0; i < 200 && command().includes(LABEL); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
  removeLeftovers()
}
