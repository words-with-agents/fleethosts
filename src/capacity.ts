// What a Linux host has free, and reservations of its memory that every user and program on it sees.
// Both are commands for the caller's own ssh, so a program keeps its connection, options and queue.
import { quote, shCommand } from "./hosts/ssh.ts";
import type { Places } from "./places.ts";

/** What a host has free now, as `capacityCommand` measured it. */
export interface HostCapacity {
  /**
   * Bytes a new reservation can take: the available memory, capped by the user's cgroup limits,
   * without what reservations hold and their processes don't use yet. Negative when overcommitted.
   */
  memoryBytes: number;
  /** Bytes that live reservations hold and their processes don't use yet. */
  reservedBytes: number;
  /** Free disk in the user's home folder. */
  diskBytes: number;
  /** Percent of the last 10 s in which some task waited for a CPU; absent without pressure stall info. */
  cpuPressure?: number;
  /** Percent of the last 10 s in which every task waited for memory; absent without pressure stall info. */
  memoryPressure?: number;
}

export interface Reservation {
  /** Memory the command may grow to. */
  memoryBytes: number;
  /** Memory that must stay free besides the reservation. */
  keepFreeBytes?: number;
  /** How the command exits when the memory is not free; it did not start then. */
  refusedExit: number;
}

/**
 * A reservation is the file `<pid>.<start time>` with the bytes it reserves and the bytes its
 * processes use. It ends with its process, so a killed one holds nothing. The folder is sticky and
 * writable by all, like /tmp: users see each other's reservations and can't change them.
 */
const MEASURE = `
d=\${FLEETHOSTS_LEASES:-/tmp/fleethosts-leases}; own=
start() { sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d ' ' -f 20; }
measure() {
  all=0; mine=0
  for f in "$d"/[0-9]*.[0-9]*; do
    [ -f "$f" ] && [ ! -L "$f" ] && [ "$f" != "$own" ] || continue
    n=\${f##*/}
    if [ "$(start "\${n%%.*}")" != "\${n#*.}" ]; then [ -O "$f" ] && rm -f "$f"; continue; fi
    m=; u=; read -r m u 2>/dev/null <"$f"
    case $m in ''|*[!0-9]*) continue ;; esac
    case $u in ''|*[!0-9]*) continue ;; esac
    [ "$m" -gt "$u" ] || continue
    all=$((all + m - u)); [ -O "$f" ] && mine=$((mine + m - u))
  done
  free=$(($(awk '/^MemAvailable:/ {printf "%.0f", $2 * 1024}' /proc/meminfo) - all))
  c=/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)
  while [ "\${c#/sys/fs/cgroup/}" != "$c" ]; do
    for l in high max; do
      h=$(cat "$c/memory.$l" 2>/dev/null)
      case $h in ''|max) continue ;; esac
      i=$(awk '$1 == "inactive_file" {print $2}' "$c/memory.stat")
      r=$((h - $(cat "$c/memory.current") + i - mine)); [ "$r" -lt "$free" ] && free=$r
    done
    c=\${c%/*}
  done
}`;

/** The command that measures a host; `readCapacity` reads what it prints. */
export const capacityCommand = (places: Places): string =>
  shCommand(
    places,
    `${MEASURE}
psi() { sed -n "s/^$2 avg10=\\([0-9.]*\\).*/\\1/p" "/proc/pressure/$1" 2>/dev/null; }
measure
echo "fleethosts-capacity $free $all $(df -Pk "$HOME" | awk 'NR == 2 {printf "%.0f", $4 * 1024}') $(psi cpu some | grep . || echo -) $(psi memory full | grep . || echo -)"`,
  );

/** The measurement in `stdout`, which may hold other lines; undefined when there is none. */
export function readCapacity(stdout: string): HostCapacity | undefined {
  const line = /^fleethosts-capacity (-?\d+) (\d+) (\d+) ([\d.]+|-) ([\d.]+|-)\r?$/m.exec(stdout);
  if (line === null) return undefined;
  const [, memory, reserved, disk, cpu, stalled] = line;
  return {
    memoryBytes: Number(memory),
    reservedBytes: Number(reserved),
    diskBytes: Number(disk),
    ...(cpu === "-" ? {} : { cpuPressure: Number(cpu) }),
    ...(stalled === "-" ? {} : { memoryPressure: Number(stalled) }),
  };
}

/**
 * The command that runs `argv` on a host while it holds a reservation, with its stdin, output and
 * exit code. The reservation is written before the memory is measured: of two that start at once
 * at least one sees the other, so both can be refused but they can't both take the same memory.
 * `argv` gets the reservation's id in `FLEETHOSTS_LEASE`. Every process with that variable counts as
 * its use, so pass it on to work that `argv` does not start itself.
 */
export const reserveCommand = (
  places: Places,
  { memoryBytes, keepFreeBytes = 0, refusedExit }: Reservation,
  argv: readonly [string, ...string[]],
): string =>
  shCommand(
    places,
    `${MEASURE}
refuse() { echo ${quote(`${places.program}: `)}"$1" >&2; exit ${refusedExit}; }
mkdir -m 1777 "$d" 2>/dev/null
[ -d "$d" ] && [ ! -L "$d" ] || refuse "$d is not a folder"
id=$$.$(start $$); own=$d/$id
put() { (umask 022; echo "${memoryBytes} $1" >"$d/.$id" && mv -f "$d/.$id" "$own"); }
trap 'rm -f "$own" "$d/.$id"' EXIT
trap 'exit 143' HUP INT TERM
put 0 2>/dev/null || refuse "could not write a reservation in $d"
measure
[ "$free" -ge ${memoryBytes + keepFreeBytes} ] || refuse "$((free / 1048576)) MiB of unreserved memory, ${Math.ceil((memoryBytes + keepFreeBytes) / 1024 ** 2)} MiB needed"
while sleep 5 && [ "$(start $$)" = "\${id#*.}" ]; do
  put "$(for e in $(grep -lsxz "FLEETHOSTS_LEASE=$id" /proc/[0-9]*/environ); do cat "\${e%environ}statm"; done | awk -v p="$(getconf PAGESIZE)" '{s += $2 - $3} END {printf "%.0f", s * p}')"
done </dev/null >/dev/null 2>&1 &
w=$!
FLEETHOSTS_LEASE=$id ${argv.map(quote).join(" ")}
s=$?; kill $w 2>/dev/null; exit $s`,
  );
