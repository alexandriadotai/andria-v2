export const EXEC_WRAPPER = "/run/alexandria-exe/exec";

// The image entrypoint drops privileges before starting the desktop. Only the SSH entrypoint
// needs a wrapper. ALEXANDRIA_EXTRA_ENV holds one KEY=value per line.
export const BOOT_SCRIPT = String.raw`set -eu
dir=/run/alexandria-exe
command=/usr/local/bin/alexandria-computer
for _ in $(seq 1 240); do
  pid=$(pgrep -o -u 1000 -f "^(/usr)?(/bin/)?bash $command\$" || true)
  [ -n "$pid" ] && break
  sleep 0.5
done
if [ -z "$pid" ]; then echo "the computer image must start the desktop as uid 1000" >&2; exit 1; fi
if [ -x "$dir/exec" ]; then exit 0; fi
mkdir -p -m 700 "$dir"
{
  tr '\0' '\n' </proc/"$pid"/environ | grep -E '^(PATH|HOME|LANG|DISPLAY|DBUS_SESSION_BUS_ADDRESS|NSS_WRAPPER_[A-Z]+|UV_[A-Z_]+)='
  printf '%s\n' "$ALEXANDRIA_EXTRA_ENV"
} >"$dir/env"
cat >"$dir/exec" <<'EOF'
#!/bin/bash
mapfile -t vars </run/alexandria-exe/env
cd /home/alexandria || exit 1
exec /usr/bin/setpriv --reuid=1000 --regid=1000 --init-groups --no-new-privs /usr/bin/env -i "${"$"}{vars[@]}" "$@"
EOF
chmod 700 "$dir/exec"
`;
