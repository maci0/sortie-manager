/**
 * Desktop: a machine's VNC server (RFB) carried over `sortie ssh` stdio. Grok VMs run TigerVNC on
 * loopback with no password (`-localhost -SecurityTypes None`), so the SSH session is the only way in.
 */
import { dirname } from "node:path";

/** The noVNC package directory; `/novnc/` serves its modules from here. */
export const NOVNC_ROOT = dirname(dirname(Bun.resolveSync("@novnc/novnc", import.meta.dir)));
/** The only paths `/novnc/` serves: noVNC's own modules and the pako it vendors. */
export const NOVNC_MODULE = /^\/novnc\/((?:core|vendor)(?:\/[\w-]+)+\.js)$/;

/** TigerVNC's port for display :1, used when no VNC server names its port on its command line. */
const DEFAULT_RFB_PORT = 5901;

/**
 * Remote command joining stdio to the VNC port. bash is named because /dev/tcp is a bash feature and
 * these machines carry no nc or socat. The port is the running server's own `-rfbport`.
 */
export const DESKTOP_SCRIPT = `bash -c 'port=${DEFAULT_RFB_PORT}; for f in /proc/[0-9]*/cmdline; do a=$(tr "\\0" " " < $f 2>/dev/null); case "$a" in *vnc*-rfbport*) set -- $a; while [ $# -gt 1 ]; do [ "$1" = -rfbport ] && [ "$2" -gt 0 ] 2>/dev/null && port=$2; shift; done;; esac; done; exec 3<>/dev/tcp/127.0.0.1/$port || { echo "no VNC server on port $port" >&2; exit 1; }; cat <&3 & cat >&3; kill $! 2>/dev/null'`;
