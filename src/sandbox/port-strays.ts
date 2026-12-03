/**
 * Strays on a computer's fixed ports. Polpo's helpers in a VM (websockify on 6080, x11vnc on 5900,
 * the tailnet forwarder on 1081) are tracked by pid files; a process that outlived its pid file
 * (a Daytona v2 memory-snapshot wake restores old processes, a manual start, an older Polpo) keeps
 * the port, the new helper dies with EADDRINUSE, and a check that only asks "does the port
 * answer?" reads the stray as success (the live view stayed "stopped" with ws=0; the old forwarder
 * held 1081). `freeport PORT PIDFILE` stops whatever listens on PORT that is not the pid file's
 * process, before the helper starts.
 *
 * It finds listeners through /proc (LISTEN sockets on the port, then the processes holding those
 * sockets), never by command-line patterns: the shell running the command contains the same words
 * and must never be matched. Without access to other users' /proc entries it frees nothing (as
 * before). What it stopped is appended to `$D/strays.log` (`D` is the caller's state folder).
 */
export const FREE_PORT_FN =
  `freeport() { K=""; H=$(printf ':%04X' "$1"); `
  + `for n in $(awk -v h="$H" 'FNR>1 && $4=="0A" && substr($2,length($2)-4)==h {print $10}' /proc/net/tcp /proc/net/tcp6 2>/dev/null); do `
  + `for f in /proc/[0-9]*/fd/*; do [ "$(readlink "$f" 2>/dev/null)" = "socket:[$n]" ] || continue; `
  + `p=\${f#/proc/}; p=\${p%%/*}; [ "$p" = "$(cat "$2" 2>/dev/null)" ] || case " $K " in *" $p "*) ;; *) K="$K $p";; esac; done; done; `
  + `[ -n "$K" ] || return 0; kill $K 2>/dev/null || true; i=0; `
  + `while [ $i -lt 20 ]; do s=0; for p in $K; do kill -0 "$p" 2>/dev/null && s=1; done; [ $s = 0 ] && break; sleep 0.1; i=$((i+1)); done; `
  + `kill -9 $K 2>/dev/null || true; echo "$(date -u +%FT%TZ) port $1: stopped stray pid(s)$K" >>"$D/strays.log" 2>/dev/null || true; return 0; }; `;

/**
 * The same guard for a daemon that owns a TCP port and a Unix socket (tailscaled: its SOCKS5
 * server on 1055 and its control socket). `freedaemon PORT SOCKET PIDFILE` stops every process
 * listening on PORT or on SOCKET that is not the pid file's process, found through /proc
 * (/proc/net/tcp{,6} for the port, /proc/net/unix for the socket path), never by name. A process
 * still in /proc after SIGTERM gets SIGKILL ("alive" is /proc/PID, so a process of another user,
 * where kill -0 says EPERM, is not read as stopped). It prints the pids it stopped (nothing when
 * there were none) and appends them to `$D/strays.log`. Seeing other users' processes needs root:
 * the caller runs it as root where it can.
 */
export const FREE_DAEMON_FN =
  `freedaemon() { K=""; H=$(printf ':%04X' "$1"); O=$(cat "$3" 2>/dev/null); `
  + `N="$(awk -v h="$H" 'FNR>1 && $4=="0A" && substr($2,length($2)-4)==h {print $10}' /proc/net/tcp /proc/net/tcp6 2>/dev/null) `
  + `$(awk -v s="$2" 'NR>1 && $8==s && $4=="00010000" {print $7}' /proc/net/unix 2>/dev/null)"; `
  + `L=""; for n in $N; do L="$L socket:[$n]"; done; [ -n "$L" ] || return 0; `
  + `for f in /proc/[0-9]*/fd/*; do l=$(readlink "$f" 2>/dev/null) || continue; case "$L " in *" $l "*) ;; *) continue;; esac; `
  + `p=\${f#/proc/}; p=\${p%%/*}; [ "$p" = "$O" ] || case " $K " in *" $p "*) ;; *) K="$K $p";; esac; done; `
  + `[ -n "$K" ] || return 0; kill $K 2>/dev/null || true; i=0; `
  + `while [ $i -lt 20 ]; do s=0; for p in $K; do [ -d "/proc/$p" ] && s=1; done; [ $s = 0 ] && break; sleep 0.1; i=$((i+1)); done; `
  + `kill -9 $K 2>/dev/null || true; echo "$(date -u +%FT%TZ) port $1 / socket $2: stopped stray pid(s)$K" >>"$D/strays.log" 2>/dev/null || true; echo "$K"; return 0; }; `;
