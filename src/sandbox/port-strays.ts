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
