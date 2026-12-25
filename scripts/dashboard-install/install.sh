#!/bin/sh
# Activeledger node dashboard installer (Linux, systemd).
#
#   sh install.sh --config <base64> --config-sha256 <hex> [--dry-run]
#   sh install.sh --uninstall [--dry-run]
#   sh install.sh --help
#
# The config comes from the install wizard. The installer checks it, then makes
# the agent's user and folders, installs the pinned npm packages, writes the
# agent's (and the updater's) config and systemd units, and starts the agent.
# For a new node it also runs the engine's own `config apply --setup`, as the
# node's user, to give the node its address and settings; the installer itself
# never writes the node's config or data. Every change it makes is
# recorded in /var/lib/activeledger/.dashboard-install/manifest, and
# --uninstall removes only what is recorded there.
set -eu
umask 077

# RELEASE-PINS-BEGIN
AL_RELEASE_VERSION='0.0.0'
AL_PIN_AGENT=''
AL_PIN_UPDATER=''
# RELEASE-PINS-END

say() { printf '%s\n' "$*"; }
warn() { printf 'activeledger installer: warning: %s\n' "$*" >&2; }
die() { printf 'activeledger installer: %s\n' "$*" >&2; exit 1; }
# npm with no settings from npmrc files (registry, scripts, proxies) and the public registry
npm_clean() { npm --userconfig /dev/null --globalconfig /dev/null --registry https://registry.npmjs.org/ "$@"; }
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

usage() {
  cat <<'EOF'
Activeledger node dashboard installer (Linux, systemd)

  sh install.sh --config <base64> --config-sha256 <hex> [--dry-run] [--fix-modes]
  sh install.sh --uninstall [--dry-run]
  sh install.sh --help

--fix-modes lets it correct the owner and mode of owner/ and agent/ in the
node's folder when they exist and differ; without it they are only reported.
--dry-run prints what would be done and changes nothing.
--uninstall removes only what this installer recorded as made by it.
Make the config with the install wizard.
EOF
}

P="${AL_ROOT_PREFIX:-}"
if [ -n "$P" ]; then
  case $P in /*) ;; *) die "AL_ROOT_PREFIX must be an absolute path" ;; esac
  case $P in *[!A-Za-z0-9._/-]*) die "AL_ROOT_PREFIX holds unusual characters" ;; esac
  printf '%s\n' "!!! AL_ROOT_PREFIX is set: every file and folder is under $P. This is for tests only. !!!" >&2
fi

MODE=install
DRY=0
FIX_MODES=0
NEED_FIX=0
CFG=
CFGSHA=
seen=
while [ $# -gt 0 ]; do
  case $1 in
    --config|--config-sha256)
      [ $# -ge 2 ] || die "$1 needs a value"
      case " $seen " in *" $1 "*) die "$1 given twice" ;; esac
      seen="$seen $1"
      if [ "$1" = --config ]; then CFG=$2; else CFGSHA=$2; fi
      shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --fix-modes) FIX_MODES=1; shift ;;
    --uninstall) MODE=uninstall; shift ;;
    --help|-h) usage; exit 0 ;;
    *) die "unknown argument (see --help)" ;;
  esac
done
if [ "$MODE" = uninstall ]; then
  [ -z "$seen" ] || die "--uninstall takes no config"
  [ "$FIX_MODES" = 0 ] || die "--fix-modes is for an install"
else
  [ -n "$CFG" ] && [ -n "$CFGSHA" ] || die "--config and --config-sha256 are both needed (see --help)"
fi

if [ "$(id -u)" != 0 ]; then
  [ "$DRY" = 1 ] || die "run as root (with sudo)"
  warn "not root: a dry run only, and some checks may not see everything"
fi

LOG="$P/var/log/activeledger-dashboard-install.log"
MDIR="$P/var/lib/activeledger/.dashboard-install"
MF="$MDIR/manifest"
WORK=$(mktemp -d)
SETUP_DIR=
trap 'rm -rf "$WORK" ${SETUP_DIR:+"$SETUP_DIR"}' EXIT
CHANGED=0

logline() {
  if [ "$DRY" = 0 ] && [ -d "$P/var/log" ]; then
    [ ! -L "$LOG" ] || die "$LOG is a symbolic link; refused"
    if [ ! -e "$LOG" ]; then (set -C; : > "$LOG") || die "cannot create $LOG"; chown root:root "$LOG"; chmod 600 "$LOG"; fi
    [ "$(stat -c %h -- "$LOG")" = 1 ] || die "$LOG has other hard links; refused"
    printf '%s\n' "$1" >> "$LOG"
  fi
}
# A change: "would ..." in a dry run
step() {
  CHANGED=1
  if [ "$DRY" = 1 ]; then say "+ $(ts) would $*"; else l="+ $(ts) $*"; say "$l"; logline "$l"; fi
}
same() { l="+ $(ts) unchanged $*"; say "$l"; logline "$l"; }
manifest_add() {
  [ "$DRY" = 1 ] && return 0
  if [ -d "$MDIR" ]; then
    grep -qxF "$1" "$MF" 2>/dev/null || printf '%s\n' "$1" >> "$MF"
  else
    printf '%s\n' "$1" >> "$WORK/pending"
  fi
}
in_manifest() { [ -f "$MF" ] && grep -qxF "$1" "$MF"; }

uid_of() { id -u "$1" 2>/dev/null || true; }
gid_of() { getent group "$1" 2>/dev/null | cut -d: -f3; }
# path owner group mode: true when the path has exactly that owner, group and mode
owned_right() {
  or_u=$(uid_of "$2"); or_g=$(gid_of "$3")
  [ -n "$or_u" ] && [ -n "$or_g" ] || return 1
  [ "$(stat -c '%u %g %a' "$1")" = "$or_u $or_g ${4#0}" ]
}

ROOT_UID=$(id -u root)
case $ROOT_UID in ''|*[!0-9]*) die "cannot read root's user id" ;; esac
export AL_ROOT_UID="$ROOT_UID"
ROOTREAL=$(realpath -e -- "${P:-/}")

# A folder on the way to a target must be owned by root and not writable by
# group or others, so nobody else can swap a path under the installer.
safe_dir() {
  sd=$(stat -c '%u %a' -- "$1")
  [ "${sd% *}" = "$ROOT_UID" ] || die "$2: $1 is not owned by root; refused"
  [ $(( 0${sd#* } & 022 )) -eq 0 ] || die "$2: $1 is writable by group or others; refused"
}
# Checks every existing folder above an (unprefixed) path, after resolving links
check_parents() {
  cp_x=$P${1%/*}
  while [ ! -e "$cp_x" ]; do cp_x=${cp_x%/*}; [ -n "$cp_x" ] || cp_x=/; done
  cp_r=$(realpath -e -- "$cp_x") || die "$1: cannot resolve its folder"
  if [ "$ROOTREAL" != / ]; then
    case $cp_r/ in "$ROOTREAL"/*) ;; *) die "$1 leads outside $P; refused" ;; esac
  fi
  cp_w=$ROOTREAL
  safe_dir "$cp_w" "$1"
  cp_o=$IFS; IFS=/
  for cp_s in ${cp_r#"$ROOTREAL"}; do
    [ -n "$cp_s" ] || continue
    cp_w=${cp_w%/}/$cp_s
    safe_dir "$cp_w" "$1"
  done
  IFS=$cp_o
}
# The node's folder is the node user's; its parents must be root's
check_node_dir() {
  check_parents "$NODE_DIR"
  [ ! -L "$P$NODE_DIR" ] || die "$NODE_DIR is a symbolic link; refused"
  cn=$(stat -c '%u %a' -- "$P$NODE_DIR")
  [ "${cn% *}" = "$(uid_of "$NODE_USER")" ] || die "$NODE_DIR is not owned by $NODE_USER; refused"
  [ $(( 0${cn#* } & 022 )) -eq 0 ] || die "$NODE_DIR is writable by group or others; refused"
}

# Changes owner and mode through an open handle, never by name: the object is
# opened without following a link, checked, changed, and must still be the
# same object (device and inode) at that path afterwards.
# path uid|- gid mode|+x dir|file fresh(1: just made by root)
FIXJS='
const fs = require("fs"), C = fs.constants;
const [p, u, g, m, kind, fresh] = process.argv.slice(1);
const die = (s) => { process.stderr.write("activeledger installer: " + p.slice((process.env.AL_ROOT_PREFIX || "").length) + " " + s + "; refused\n"); process.exit(3); };
let fd;
try { fd = fs.openSync(p, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK | (kind === "dir" ? C.O_DIRECTORY : 0)); }
catch (e) {
  let link = e.code === "ELOOP";
  try { link = link || fs.lstatSync(p).isSymbolicLink(); } catch {}
  die(link ? "is a symbolic link" : "cannot be opened safely (" + e.code + ")");
}
const a = fs.fstatSync(fd);
if (kind === "dir" ? !a.isDirectory() : !a.isFile()) die("is not a " + (kind === "dir" ? "folder" : "plain file"));
if (kind !== "dir" && a.nlink !== 1) die("has other hard links");
if (fresh === "1" && a.uid !== Number(process.env.AL_ROOT_UID)) die("changed after it was made");
const mode = m === "+x" ? (a.mode & 0o7777) | 1 : parseInt(m, 8);
if (u !== "-") fs.fchownSync(fd, Number(u), Number(g));
fs.fchmodSync(fd, mode);
const b = fs.fstatSync(fd);
let c;
try { c = fs.lstatSync(p); } catch { die("was moved while it was changed"); }
if (c.dev !== a.dev || c.ino !== a.ino) die("was replaced while it was changed");
if ((b.mode & 0o7777) !== mode) die("did not take mode " + m);
'
fix_obj() {
  if [ "$2" = - ]; then fo_u=-; fo_g=-; else
    fo_u=$(uid_of "$2"); fo_g=$(gid_of "$3")
    [ -n "$fo_u" ] && [ -n "$fo_g" ] || die "$1: unknown user $2 or group $3"
  fi
  node -e "$FIXJS" "$1" "$fo_u" "$fo_g" "$4" "$5" "$6"
}

# Gives a whole folder to another owner. take: to root, from the top down, so
# each folder is closed to its old owner before its entries are read; leaves
# KEPT_MARK in it. give: back again, from the bottom up, with the top folder
# last, so the new owner reaches nothing before it is done. Entries are reached
# through the open handle of their folder, never by a path from the top, and
# links are not followed. take needs every entry to belong to al-agent, and
# only when it takes up a run that stopped (the top folder is root's, with
# KEPT_MARK) also root's; give needs al-agent or root. A file with other hard
# links is refused. Folders in it lose write access for group and others.
# Either can be run again after it stopped half way.
# path uid gid take|give
KEPT_MARK=.kept-by-uninstall
TREEJS='
const fs = require("fs"), C = fs.constants;
const [p, u, g, way, mark, ag] = process.argv.slice(1), uid = Number(u), gid = Number(g), take = way === "take";
const root = Number(process.env.AL_ROOT_UID), agent = Number(ag);
const top = p.slice((process.env.AL_ROOT_PREFIX || "").length);
const die = (s) => { process.stderr.write("activeledger installer: " + s.replace(/[^ -~]/g, "?") + "; refused\n"); process.exit(3); };
process.on("uncaughtException", (e) => die(top + " could not be given to another owner (" + (e.code || e.message) + ")"));
const open = (at, name) => {
  try { return fs.openSync(at, C.O_RDONLY | C.O_NOFOLLOW | C.O_DIRECTORY | C.O_NONBLOCK); }
  catch (e) { die(name + " cannot be opened safely as a folder (" + e.code + ")"); }
};
const fd = open(p, top), dir = "/proc/self/fd/" + fd, markAt = dir + "/" + mark, a = fs.fstatSync(fd);
const marked = () => {
  try { const s = fs.lstatSync(markAt); return s.isFile() && s.uid === root && s.nlink === 1; } catch { return false; }
};
// Anything else of that name is moved aside, and handled as every other entry
const putMark = () => {
  try { fs.renameSync(markAt, markAt + "-" + Date.now()); } catch (e) { if (e.code !== "ENOENT") throw e; }
  fs.writeFileSync(markAt, "Given to root by the dashboard uninstall. The installer gives this folder back to al-agent.\n", { flag: "wx", mode: 0o600 });
};
const resumed = a.uid === root && marked();
const known = (s, name) => {
  if (s.uid === agent || (s.uid === root && (resumed || !take))) return;
  die(name + (take && !resumed ? " does not belong to al-agent" : " belongs to neither al-agent nor root"));
};
// Names are bytes, not always UTF-8. change false: only checks
const walk = (at, name, change) => {
  for (const n of fs.readdirSync(at, { encoding: "buffer" })) {
    const e = Buffer.concat([Buffer.from(at + "/"), n]), called = name + "/" + n;
    if (name === top && String(n) === mark && marked()) continue;
    const s = fs.lstatSync(e);
    if (s.isDirectory()) {
      const d = open(e, called), o = fs.fstatSync(d);
      known(o, called);
      if (change && take) fs.fchownSync(d, uid, gid);
      if (change) fs.fchmodSync(d, o.mode & 0o7755);
      walk("/proc/self/fd/" + d, called, change);
      if (change && !take) fs.fchownSync(d, uid, gid);
      fs.closeSync(d);
    } else {
      known(s, called);
      if (s.nlink !== 1) die(called + " has other hard links");
      if (change) fs.lchownSync(e, uid, gid);
    }
  }
};
if (take) {
  if (a.uid === root && a.uid !== agent && !resumed) die(top + " is owned by root and was not left by an uninstall");
  known(a, top);
  // All of it is checked first, so a refusal changes nothing; and again as each entry is changed
  walk(dir, top, false);
  // Written first, so a run that stops after the next line can be taken up again
  if (!marked()) putMark();
  fs.fchownSync(fd, uid, gid);
  fs.fchmodSync(fd, 0o700);
  if (!marked()) putMark();
  walk(dir, top, true);
} else {
  if (a.uid !== root) die(top + " is not owned by root");
  if (!marked()) die(top + " was not left by an uninstall");
  walk(dir, top, false);
  walk(dir, top, true);
  fs.rmSync(markAt);
  fs.fchmodSync(fd, 0o700);
  fs.fchownSync(fd, uid, gid);
}
let c;
try { c = fs.lstatSync(p); } catch { die(top + " was moved while it was changed"); }
if (c.dev !== a.dev || c.ino !== a.ino) die(top + " was replaced while it was changed");
'
own_tree() {
  ot_u=$(uid_of "$2"); ot_g=$(gid_of "$3")
  ot_a=$(uid_of al-agent)
  [ -n "$ot_u" ] && [ -n "$ot_g" ] && [ -n "$ot_a" ] || die "$1: unknown user $2 or group $3"
  node -e "$TREEJS" "$1" "$ot_u" "$ot_g" "$4" "$KEPT_MARK" "$ot_a"
}

# path owner group mode record(1/0) tree(root|node)
ensure_dir() {
  ed_t="$P$1"
  if [ "$6" = node ]; then check_node_dir; else check_parents "$1"; fi
  [ ! -L "$ed_t" ] || die "$1 is a symbolic link; refused"
  if [ -d "$ed_t" ]; then
    if owned_right "$ed_t" "$2" "$3" "$4"; then
      same "dir $1 $2:$3 $4"
    elif [ "$6" = node ] && [ "$FIX_MODES" = 0 ]; then
      warn "$1 is not $2:$3 $4: not changed. Check it, then run again with --fix-modes"
      NEED_FIX=1
    else
      step "fix dir $1 $2:$3 $4"
      [ "$DRY" = 1 ] || fix_obj "$ed_t" "$2" "$3" "$4" dir 0
    fi
  elif [ -e "$ed_t" ]; then
    die "$1 exists and is not a folder"
  else
    step "create dir $1 $2:$3 $4"
    if [ "$DRY" = 0 ]; then
      if [ "$6" = node ]; then
        # made 0700 by root (umask 077), then set through a handle
        mkdir "$ed_t"
        fix_obj "$ed_t" "$2" "$3" "$4" dir 1
      else
        install -d -o "$2" -g "$3" -m "$4" "$ed_t"
        if [ -L "$ed_t" ] || ! owned_right "$ed_t" "$2" "$3" "$4"; then die "$1 is not as made; refused"; fi
      fi
      [ "$5" = 0 ] || manifest_add "dir $1"
    fi
  fi
}

# src dest owner group mode; sets FILE_CHANGED=1 when the file is written
FILE_CHANGED=0
put_file() {
  pf_t="$P$2"
  check_parents "$2"
  [ ! -L "$pf_t" ] || die "$2 is a symbolic link; refused"
  if [ -f "$pf_t" ]; then
    [ "$(stat -c %h -- "$pf_t")" = 1 ] || die "$2 has other hard links; refused"
    if cmp -s "$1" "$pf_t"; then
      if owned_right "$pf_t" "$3" "$4" "$5"; then
        same "file $2 $3:$4 $5"
      else
        step "fix file $2 $3:$4 $5"
        [ "$DRY" = 1 ] || fix_obj "$pf_t" "$3" "$4" "$5" file 0
      fi
      return 0
    fi
    pf_s=$(date -u +%Y%m%dT%H%M%SZ)
    step "replace file $2 $3:$4 $5 (old one kept as $2.bak-$pf_s)"
    if [ "$DRY" = 0 ]; then
      cp -p "$pf_t" "$pf_t.bak-$pf_s"
      install -o "$3" -g "$4" -m "$5" "$1" "$pf_t"
    fi
  elif [ -e "$pf_t" ]; then
    die "$2 exists and is not a plain file"
  else
    step "create file $2 $3:$4 $5"
    if [ "$DRY" = 0 ]; then
      install -o "$3" -g "$4" -m "$5" "$1" "$pf_t"
      manifest_add "file $2"
    fi
  fi
  FILE_CHANGED=1
}

make_manifest_dir() {
  [ "$DRY" = 0 ] || return 0
  if [ ! -d "$MDIR" ]; then
    install -d -o root -g root -m 0700 "$MDIR"
  fi
  if [ -f "$WORK/pending" ]; then
    while IFS= read -r ml; do manifest_add "$ml"; done < "$WORK/pending"
    rm -f "$WORK/pending"
  fi
  [ -f "$MF" ] || : > "$MF"
  chmod 600 "$MF"
}

# ---------------------------------------------------------------- uninstall
if [ "$MODE" = uninstall ]; then
  say "activeledger dashboard uninstall$( [ "$DRY" = 1 ] && printf ' (dry run)')"
  if [ ! -f "$MF" ]; then
    say "Nothing is recorded in /var/lib/activeledger/.dashboard-install/manifest, so nothing is removed."
    exit 0
  fi
  cp "$MF" "$WORK/m"
  logline "+ $(ts) uninstall start"
  units= ; files= ; dirs= ; pkgs= ; user= ; agents= ; undone=0
  while IFS= read -r ml; do
    case $ml in
      "file /etc/systemd/system/activeagent.service"|"file /etc/systemd/system/activeagent.socket"|"file /etc/systemd/system/activeupdate.service")
        units="$units ${ml##*/}"; files="$files ${ml#file }" ;;
      "file /etc/activeledger/agent.json"|"file /etc/activeledger/config-policy.json"|"file /etc/activeledger/update.json"|"file /etc/activeledger/updater.npmrc"|"file /etc/activeledger/profile.json")
        files="$files ${ml#file }" ;;
      "dir /etc/activeledger"|"dir /var/lib/activeledger"|"dir /var/lib/activeledger/agent-share"|"dir /opt/activeledger"|"dir /var/lib/activeledger/update")
        dirs="${ml#dir } $dirs" ;;
      "npm @activeledger/activeagent"|"npm @activeledger/activeupdate") pkgs="$pkgs ${ml#npm }" ;;
      "user al-agent") user=al-agent ;;
      "agent-dir /"*[!A-Za-z0-9._/-]*) warn "manifest line not understood, left alone: $ml" ;;
      "agent-dir /"*"/agent") agents="$agents ${ml#agent-dir }" ;;
      *) warn "manifest line not understood, left alone: $ml" ;;
    esac
  done < "$WORK/m"
  # A manifest from before the agent's folder was recorded: agent.json names it, and is read before it is removed
  if [ -n "$user" ] && [ -z "$agents" ] && in_manifest "file /etc/activeledger/agent.json"; then
    ud=$(node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).nodeDir;
if (typeof d !== "string" || !/^\/[A-Za-z0-9._\/-]+$/.test(d) || d.split("/").includes("..")) process.exit(1);
process.stdout.write(d + "/agent");' "$P/etc/activeledger/agent.json" 2>/dev/null) || ud=
    if [ -n "$ud" ]; then agents=" $ud"; else user=; warn "cannot tell from /etc/activeledger/agent.json where the agent's folder is, so al-agent is kept: give that folder to root, then remove the user yourself"; fi
  fi
  for u in $units; do
    step "stop and disable unit $u"
    [ "$DRY" = 1 ] || systemctl disable --now "$u" || warn "could not stop $u"
  done
  for f in $files; do
    if [ -e "$P$f" ] || [ -L "$P$f" ]; then
      step "remove file $f"
      [ "$DRY" = 1 ] || rm -f "$P$f"
    fi
  done
  if [ -n "$units" ]; then
    step "run systemctl daemon-reload"
    [ "$DRY" = 1 ] || systemctl daemon-reload
  fi
  # An install from before npm ran without npmrc settings may be under the
  # global folder a global npmrc names: remove it there too
  np_other=$(npm --userconfig /dev/null --registry https://registry.npmjs.org/ root -g 2>/dev/null || true)
  np_clean_root=$(npm_clean root -g 2>/dev/null || true)
  for p in $pkgs; do
    step "uninstall npm $p"
    [ "$DRY" = 1 ] || npm_clean uninstall -g "$p" || warn "npm uninstall $p failed"
    if [ -n "$np_other" ] && [ "$np_other" != "$np_clean_root" ] && [ -d "$np_other/$p" ]; then
      step "uninstall npm $p from $np_other"
      [ "$DRY" = 1 ] || npm --userconfig /dev/null --registry https://registry.npmjs.org/ uninstall -g --ignore-scripts "$p" || warn "npm uninstall $p from $np_other failed"
    fi
  done
  if [ -n "$user" ] && [ -z "$(uid_of al-agent)" ]; then
    warn "the user al-agent is gone already, so the kept agent/ folder is left as it is: give it to root yourself"
    user=
  fi
  # The kept agent/ folder belongs to root before its user is removed
  if [ -n "$user" ]; then
    for a in $agents; do
      [ -e "$P$a" ] || [ -L "$P$a" ] || continue
      step "give $a and everything in it to root"
      [ "$DRY" = 1 ] || (check_parents "${a%/*}"; [ ! -L "$P${a%/*}" ] || die "${a%/*} is a symbolic link; refused"; own_tree "$P$a" root root take) || { undone=1; warn "$a was not given to root, so al-agent is kept: correct what is named above, then run --uninstall again"; }
    done
    if [ "$undone" = 0 ]; then
      step "remove user al-agent"
      [ "$DRY" = 1 ] || userdel al-agent || { undone=1; warn "userdel al-agent failed, so the user is kept: run --uninstall again when nothing runs as al-agent"; }
    fi
  fi
  if [ "$DRY" = 0 ]; then
    rm -f "$MF"
    if [ "$undone" = 1 ]; then
      # What the next --uninstall has left to do
      for a in $agents; do printf 'agent-dir %s\n' "$a" >> "$MF"; done
      echo "user al-agent" >> "$MF"
      ! grep -qxF "dir /var/lib/activeledger" "$WORK/m" || echo "dir /var/lib/activeledger" >> "$MF"
    fi
    rmdir "$MDIR" 2>/dev/null || true
  fi
  for d in $dirs; do
    if [ -d "$P$d" ] && [ ! -L "$P$d" ]; then
      if [ -z "$(ls -A "$P$d")" ] || { [ "$DRY" = 1 ] && [ "$d" = /var/lib/activeledger ] && [ "$(ls -A "$P$d")" = .dashboard-install ]; }; then
        step "remove empty dir $d"
        [ "$DRY" = 1 ] || rmdir "$P$d"
      else
        say "kept dir $d: not empty"
      fi
    fi
  done
  say "Kept: the node's folder and everything in it (owner/, agent/ with the audit log and passkeys),"
  say "the contents of the updater's state folder, .bak- copies of replaced files, the install log,"
  say "and anything this installer did not make."
  if [ -n "$user" ] && [ "$undone" = 0 ]; then say "agent/ belongs to root now; installing again gives it back to al-agent."; fi
  say "If the agent made a local CA, its private key is kept too, in agent/tls/ca.key in the node's folder. It can sign"
  say "certificates for this node's names that your devices trust. If you will not install again, delete that file and"
  say "remove the CA from each device; otherwise leave it, and a new install goes on using it."
  logline "+ $(ts) uninstall done"
  exit 0
fi

# ---------------------------------------------------------------- install
case $CFG in *[!A-Za-z0-9+/=]*) die "the config is not base64 (damaged paste?)" ;; esac
case $CFGSHA in *[!0-9a-f]*) die "--config-sha256 must be 64 lower-case hex characters" ;; esac
[ ${#CFGSHA} -eq 64 ] || die "--config-sha256 must be 64 lower-case hex characters"
[ ${#CFG} -le 65536 ] || die "the config is too long"
printf '%s' "$CFG" | base64 -d > "$WORK/config.json" 2>/dev/null || die "the config is not valid base64 (damaged paste?)"
got=$(sha256sum "$WORK/config.json" | cut -d' ' -f1)
[ "$got" = "$CFGSHA" ] || die "config hash mismatch: the config's sha256 is $got, the command says $CFGSHA (damaged or cut paste?)"
say "config sha256 $got"
say "Compare it with the one the wizard showed before you go on."

command -v node >/dev/null 2>&1 || die "node is not on PATH: install Node.js 24 or later first"
major=$(node -p 'process.versions.node.split(".")[0]')
case $major in ''|*[!0-9]*) die "cannot read the node version" ;; esac
[ "$major" -ge 24 ] || die "node $major is too old: Node.js 24 or later is needed"

mkdir "$WORK/stage"
node - "$WORK" "$P" "$AL_RELEASE_VERSION" "$DRY" <<'NODE'
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), crypto = require("crypto"), cp = require("child_process"), net = require("net");
const [work, prefix, release, dry] = process.argv.slice(2);
const dryRun = dry === "1";
const fail = (m) => { process.stderr.write("activeledger installer: " + m + "\n"); process.exit(2); };
const warn = (m) => process.stderr.write("activeledger installer: warning: " + m + "\n");
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

let text;
try { text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(path.join(work, "config.json"))); } catch { fail("the config is not UTF-8"); }
let c;
try { c = JSON.parse(text); } catch { fail("the config is not JSON"); }
const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
if (JSON.stringify(canon(c)) !== text) fail("the config is not canonical JSON");

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const shape = (v, where, keys) => {
  if (!isObj(v)) fail(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!keys.includes(k)) fail(`unknown key ${where}.${k}`);
  for (const k of keys) if (!own(v, k)) fail(`missing ${where}.${k}`);
};
const str = (v, where) => { if (typeof v !== "string") fail(`${where} must be a string`); return v; };
const ipv4 = (s) => /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(s) && s.split(".").every((p) => Number(p) <= 255);
const v6words = (s) => {
  if (typeof s !== "string" || s !== s.toLowerCase() || s.includes("%") || !net.isIPv6(s)) return null;
  let t = s, tail = [];
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) { if (!ipv4(m[2])) return null; const q = m[2].split(".").map(Number); tail = [(q[0] << 8) | q[1], (q[2] << 8) | q[3]]; t = m[1].endsWith("::") ? m[1] : m[1].slice(0, -1); }
  const halves = t.split("::");
  if (halves.length > 2) return null;
  const part = (h) => (h === "" ? [] : h.split(":").map((x) => parseInt(x, 16)));
  const a = part(halves[0]), b = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - tail.length - a.length - b.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const w = [...a, ...Array(halves.length === 2 ? fill : 0).fill(0), ...b, ...tail];
  return w.length === 8 && w.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? w : null;
};
const isIp = (s) => ipv4(s) || v6words(s) !== null;
const loopback = (s) => s === "127.0.0.1" || (v6words(s) || []).join(",") === "0,0,0,0,0,0,0,1";
const privateIp = (s) => {
  if (ipv4(s)) {
    const [a, b] = s.split(".").map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const w = v6words(s);
  return w !== null && (w[0] & 0xfe00) === 0xfc00;
};
const hostname = (s, where) => {
  str(s, where);
  if (s.length > 253 || ipv4(s) || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(s)) fail(`${where} is not a lower-case host name`);
  return s;
};
const absPath = (s, where) => {
  str(s, where);
  if (s.length > 200 || !/^\/[A-Za-z0-9._\/-]+$/.test(s) || s.includes("//") || s.endsWith("/") || s.split("/").slice(1).some((x) => x === "." || x === "..")) fail(`${where} is not a plain absolute path`);
  return s;
};
const label = (s, where) => {
  str(s, where);
  const n = [...s].length;
  if (n < 1 || n > 64 || !/^[\p{L}\p{N} ._-]+$/u.test(s)) fail(`${where} must be 1 to 64 letters, digits, spaces, dots, dashes or underscores`);
  return s;
};
const hex64 = (s, where) => { if (typeof s !== "string" || !/^[0-9a-f]{64}$/.test(s)) fail(`${where} must be 64 lower-case hex characters`); return s; };
const httpsUrl = (s, where) => {
  str(s, where);
  let u;
  try { u = new URL(s); } catch { fail(`${where} is not a URL`); }
  if (s.length > 512 || !/^https:\/\/[A-Za-z0-9._~:\/?#\[\]@!&()*+,;=%-]+$/.test(s) || u.protocol !== "https:" || u.username || u.password || !u.hostname) fail(`${where} must be an https URL without credentials, at most 512 characters`);
  return s;
};
const SPKI_PREFIX = "302a300506032b6570032100";
const signers = (list, where) => {
  if (!Array.isArray(list) || list.length < 1 || list.length > 16) fail(`${where} must list 1 to 16 signers`);
  const ids = new Set(), keys = new Set();
  return list.map((s, i) => {
    shape(s, `${where}[${i}]`, ["id", "key"]);
    if (typeof s.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(s.id)) fail(`${where}[${i}].id is not a valid signer id`);
    if (typeof s.key !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(s.key)) fail(`${where}[${i}].key is not base64`);
    const der = Buffer.from(s.key, "base64");
    if (der.length !== 44 || der.toString("base64") !== s.key || der.subarray(0, 12).toString("hex") !== SPKI_PREFIX) fail(`${where}[${i}].key is not an Ed25519 public key`);
    try { crypto.createPublicKey({ key: der, format: "der", type: "spki" }); } catch { fail(`${where}[${i}].key is not an Ed25519 public key`); }
    if (ids.has(s.id) || keys.has(s.key)) fail(`${where} repeats a signer id or key`);
    ids.add(s.id); keys.add(s.key);
    return { id: s.id, publicPem: `-----BEGIN PUBLIC KEY-----\n${s.key}\n-----END PUBLIC KEY-----\n` };
  });
};
const threshold = (t, n, where) => { if (!Number.isInteger(t) || t < 1 || t > n) fail(`${where} must be a whole number from 1 to ${n}`); return t; };

shape(c, "config", ["v", "release", "os", "expires", "expectHost", "nodeDir", "nodeUser", "name", "ownerLabel", "components", "claimHash", "listen", "tls", "windows", "thresholds", "updates", "profile", "setup"]);
if (c.v !== 1) fail("config v must be 1");
if (typeof c.release !== "string" || !/^\d+\.\d+\.\d+$/.test(c.release)) fail("config release must be x.y.z");
if (c.os !== "linux") fail(`this config is for ${String(c.os).slice(0, 16)}, not linux`);
str(c.expires, "expires");
if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(c.expires) || Number.isNaN(Date.parse(c.expires))) fail("expires must be an ISO time in UTC");
if (c.expectHost !== "") hostname(c.expectHost, "expectHost");
absPath(c.nodeDir, "nodeDir");
if (typeof c.nodeUser !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(c.nodeUser) || c.nodeUser === "root" || c.nodeUser === "al-agent") fail("nodeUser is not a usable user name (not root, not al-agent)");
label(c.name, "name");
label(c.ownerLabel, "ownerLabel");
const comps = JSON.stringify(c.components);
if (![`["agent"]`, `["agent","updater"]`, `["updater"]`].includes(comps)) fail("components must be [agent], [agent, updater] or [updater]");
const wantAgent = c.components.includes("agent"), wantUpdater = c.components.includes("updater");
if (wantAgent || c.claimHash !== "") hex64(c.claimHash, "claimHash");
shape(c.listen, "listen", ["host", "port"]);
str(c.listen.host, "listen.host");
if (!loopback(c.listen.host) && !privateIp(c.listen.host)) fail("listen.host must be 127.0.0.1, ::1 or a private address");
if (!Number.isInteger(c.listen.port) || c.listen.port < 1 || c.listen.port > 65535) fail("listen.port must be a whole number from 1 to 65535");
shape(c.tls, "tls", ["mode", "hostnames", "addresses", "certFile", "keyFile"]);
if (!["off", "local-ca", "self-signed", "files"].includes(c.tls.mode)) fail("tls.mode must be off, local-ca, self-signed or files");
if (!Array.isArray(c.tls.hostnames) || c.tls.hostnames.length > 20 || !Array.isArray(c.tls.addresses) || c.tls.addresses.length > 20) fail("tls.hostnames and tls.addresses must be lists of at most 20");
c.tls.hostnames.forEach((h, i) => hostname(h, `tls.hostnames[${i}]`));
c.tls.addresses.forEach((a, i) => { if (!isIp(a)) fail(`tls.addresses[${i}] is not an IP address`); });
if (new Set(c.tls.hostnames).size !== c.tls.hostnames.length || new Set(c.tls.addresses).size !== c.tls.addresses.length) fail("tls lists repeat a name or address");
const tlsOn = c.tls.mode !== "off";
if (tlsOn && c.tls.hostnames.length < 1) fail("tls needs at least one host name");
if (!tlsOn && (c.tls.hostnames.length || c.tls.addresses.length)) fail("tls is off, so hostnames and addresses must be empty");
if (!tlsOn && !loopback(c.listen.host)) fail("with tls off the agent must listen on 127.0.0.1 or ::1");
if (c.tls.mode === "files") { absPath(c.tls.certFile, "tls.certFile"); absPath(c.tls.keyFile, "tls.keyFile"); }
else if (c.tls.certFile !== "" || c.tls.keyFile !== "") fail("tls.certFile and tls.keyFile are only for files mode");
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
if (c.windows !== null) {
  shape(c.windows, "windows", ["timezone", "windows"]);
  if (typeof c.windows.timezone !== "string" || !/^[A-Za-z0-9_+\/-]{1,64}$/.test(c.windows.timezone)) fail("windows.timezone is not a time zone name");
  try { new Intl.DateTimeFormat("en", { timeZone: c.windows.timezone }); } catch { fail("windows.timezone is not a known time zone"); }
  if (!Array.isArray(c.windows.windows) || c.windows.windows.length < 1 || c.windows.windows.length > 16) fail("windows.windows must list 1 to 16 windows");
  c.windows.windows.forEach((w, i) => {
    shape(w, `windows.windows[${i}]`, ["days", "hours"]);
    if (!Array.isArray(w.days) || w.days.length < 1 || new Set(w.days).size !== w.days.length || !w.days.every((d) => DAYS.includes(d))) fail(`windows.windows[${i}].days must be day names like Mon`);
    if (typeof w.hours !== "string" || !/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(w.hours)) fail(`windows.windows[${i}].hours must be HH:MM-HH:MM`);
  });
}
if (c.thresholds !== "one" && c.thresholds !== "two") fail("thresholds must be one or two");
let catalogSigners = null, profileSigners = null;
if (c.updates !== null) {
  shape(c.updates, "updates", ["catalogUrl", "signers", "threshold", "firstInstall"]);
  httpsUrl(c.updates.catalogUrl, "updates.catalogUrl");
  catalogSigners = signers(c.updates.signers, "updates.signers");
  threshold(c.updates.threshold, catalogSigners.length, "updates.threshold");
  if (typeof c.updates.firstInstall !== "boolean") fail("updates.firstInstall must be true or false");
}
if (c.profile !== null) {
  shape(c.profile, "profile", ["url", "sha256", "signers", "threshold"]);
  httpsUrl(c.profile.url, "profile.url");
  hex64(c.profile.sha256, "profile.sha256");
  profileSigners = signers(c.profile.signers, "profile.signers");
  threshold(c.profile.threshold, profileSigners.length, "profile.threshold");
}
// The node's own setup: `config apply --setup` checks every field; here only
// that it is that file, and that it does nothing but a first setup
if (c.setup !== null) {
  shape(c.setup, "setup", ["v", "kind", "ops"]);
  if (c.setup.v !== 1 || c.setup.kind !== "activeledger.config-change") fail("setup is not a config change file");
  if (!Array.isArray(c.setup.ops) || c.setup.ops.length < 1 || c.setup.ops.length > 64) fail("setup.ops must list 1 to 64 operations");
  c.setup.ops.forEach((o, i) => {
    if (!isObj(o) || !["self", "set", "neighbour.add"].includes(o.op)) fail(`setup.ops[${i}] is not a setup operation`);
    if (o.op !== "set" && !ipv4(o.host)) fail(`setup.ops[${i}].host must be an IPv4 address`);
    if (o.op !== "set" && (!Number.isInteger(o.port) || o.port < 2 || o.port > 65534)) fail(`setup.ops[${i}].port must be a whole number from 2 to 65534`);
  });
}
if (wantUpdater !== (c.updates !== null)) fail("updates must be set exactly when the updater is a component");
if (c.profile !== null && !wantUpdater) fail("profile needs the updater");

// The machine
const unstamped = release === "0.0.0";
if (unstamped) {
  if (!dryRun) fail("this installer is not a stamped release, so it only does dry runs");
  warn("this installer is not a stamped release: a preview, and the release check is skipped");
} else if (c.release !== release) fail(`this config is for release ${c.release}, this installer is ${release}`);
const now = Date.now(), exp = Date.parse(c.expires);
if (exp <= now) fail("this config has expired: make a new one in the wizard");
if (exp > now + 30 * 86400000) fail("this config expires more than 30 days ahead, which is refused");
if (c.expectHost !== "") {
  const h = os.hostname().toLowerCase();
  if (h !== c.expectHost && h.split(".")[0] !== c.expectHost) fail(`this config is for host ${c.expectHost}, this host is ${h}`);
}
// Asked before anything is changed: the agent cannot start on an address the host does not have
if (wantAgent && !loopback(c.listen.host)) {
  const same = (s) => (v6words(s) || [s]).join(",");
  const here = Object.values(os.networkInterfaces()).flat().map((i) => i.address.toLowerCase());
  if (!here.some((a) => same(a) === same(c.listen.host))) fail(`listen.host ${c.listen.host} is not an address of this host now (it has ${here.filter((a) => privateIp(a)).join(", ") || "no private address"}): make a new command in the wizard with one of them as the listen address, under More options`);
}
const run = (cmd, args) => { try { return cp.execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
const at = (p) => prefix + p;
const check = (p, what, needDir) => {
  try {
    const s = fs.lstatSync(at(p));
    if (needDir ? !s.isDirectory() : s.isSymbolicLink()) fail(`${p} is not ${what}`);
  } catch (e) {
    if (e && e.code === "EACCES" && dryRun) { warn(`cannot check ${p} as this user`); return; }
    fail(`${p} not found: install and run the node first`);
  }
};
check(c.nodeDir, "a folder", true);
if (c.setup === null) {
  check(c.nodeDir + "/config.json", "a file", false);
  check(c.nodeDir + "/.identity", "a file", false);
}
const nodeUid = run("id", ["-u", c.nodeUser]);
if (!nodeUid || !/^\d+$/.test(nodeUid)) fail(`user ${c.nodeUser} does not exist`);
const nodeGroup = run("id", ["-gn", c.nodeUser]);
if (!nodeGroup || !/^[a-z_][a-z0-9_-]{0,31}$/.test(nodeGroup) || nodeGroup === "al-agent" || nodeGroup === "root") fail(`the group of ${c.nodeUser} is not usable`);
if (run("id", ["-u", "al-agent"]) !== null) {
  const g = (run("id", ["-Gn", "al-agent"]) || "").split(/\s+/);
  if (g.includes(nodeGroup)) fail(`al-agent is in the group ${nodeGroup}; it must not be`);
}
const rootUid = run("id", ["-u", "root"]);
try {
  const s = fs.lstatSync(at("/var/lib/activeledger"));
  if (!s.isDirectory() || String(s.uid) !== rootUid || (s.mode & 0o022) !== 0) fail("/var/lib/activeledger must be a folder owned by root and not writable by group or others");
} catch (e) { if (e && e.code !== "ENOENT") fail("cannot check /var/lib/activeledger"); }
// The same settings as every npm call below: none from npmrc files, the public registry
const npmRoot = run("npm", ["--userconfig", "/dev/null", "--globalconfig", "/dev/null", "--registry", "https://registry.npmjs.org/", "root", "-g"]);
if (npmRoot === null) fail("npm is needed (npm root -g failed)");
absPath(npmRoot, "npm root -g");
const nodeBin = absPath(process.execPath, "the node program's path");
const systemctl = (process.env.PATH || "").split(":").map((d) => d + "/systemctl").find((f) => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } });
if (!systemctl) fail("systemctl not found: this installer needs systemd");
absPath(systemctl, "systemctl's path");

// What to write
const port = c.listen.port, host = c.listen.host, lowPort = port < 1024;
const hostPort = (v6words(host) ? `[${host}]` : host) + ":" + port;
const h0 = c.tls.hostnames[0];
const rpId = tlsOn ? h0 : "localhost";
const origins = tlsOn ? [`https://${h0}${port === 443 ? "" : ":" + port}`] : [`http://localhost:${port}`];
const n = c.thresholds === "two" ? 2 : 1;
const out = (name, s) => fs.writeFileSync(path.join(work, "stage", name), s);
const json = (o) => JSON.stringify(o, null, 2) + "\n";
const agentJs = `${npmRoot}/@activeledger/activeagent/lib/index.js`;
const updateJs = `${npmRoot}/@activeledger/activeupdate/lib/index.js`;
if (wantAgent) {
  const tls = { mode: c.tls.mode, hostnames: c.tls.hostnames, addresses: c.tls.addresses };
  if (c.tls.mode === "files") Object.assign(tls, { certFile: c.tls.certFile, keyFile: c.tls.keyFile });
  const a = { enabled: true, name: c.name, nodeDir: c.nodeDir, host, port, allowPrivateBind: !loopback(host), claimHash: c.claimHash, tls };
  if (!tlsOn) Object.assign(a, { rpId, origins });
  if (c.windows) a.actionWindows = { timezone: c.windows.timezone, windows: c.windows.windows };
  a.approvalThresholds = n === 2 ? { update: 2, rollback: 2, "build.raise": 2, "config.change": 2 } : {};
  if (wantUpdater) a.updater = "/run/activeledger/update.sock";
  Object.assign(a, { updaterPasskeys: "/var/lib/activeledger/agent-share/passkeys.json", configChanges: "/var/lib/activeledger/agent-share/changes" });
  out("agent.json", json(a));
  // Who may approve a config change made in the dashboard: read by "activeledger config apply", written by root only
  const policy = { passkeys: a.updaterPasskeys, rpId, origins, approvers: [], thresholds: a.approvalThresholds, cancelSeconds: 60 };
  if (a.actionWindows) policy.actionWindows = a.actionWindows;
  out("config-policy.json", json({ v: 1, approvals: policy }));
  out("activeagent.service", [
    "[Unit]", "Description=Activeledger node agent",
    ...(lowPort ? ["Requires=activeagent.socket"] : []), "Wants=network-online.target", `After=network-online.target${lowPort ? " activeagent.socket" : ""}`,
    // Tried again until its address is there, however long that takes after a boot
    "StartLimitIntervalSec=0",
    "", "[Service]", "User=al-agent", "Group=al-agent",
    `ExecStart=${nodeBin} ${agentJs} start --config /etc/activeledger/agent.json`,
    "NoNewPrivileges=yes", "CapabilityBoundingSet=", "ProtectSystem=strict",
    `ReadWritePaths=${c.nodeDir}/agent /var/lib/activeledger/agent-share`,
    "PrivateTmp=yes", "Restart=on-failure", "RestartSec=5", "", "[Install]", "WantedBy=multi-user.target", ""].join("\n"));
  if (lowPort) out("activeagent.socket", ["[Unit]", "Description=Activeledger node agent, HTTPS socket", "", "[Socket]", `ListenStream=${hostPort}`, "FreeBind=yes", "", "[Install]", "WantedBy=sockets.target", ""].join("\n"));
}
if (wantUpdater) {
  const target = `linux-${process.arch}-node${process.versions.node.split(".")[0]}`;
  const u = {
    enabled: false, target, nodeId: "", installRoot: "/opt/activeledger", stateDir: "/var/lib/activeledger/update",
    firstInstall: c.updates.firstInstall ? ["engine"] : [],
    components: { engine: { package: "@activeledger/activeledger" } },
    catalog: { url: c.updates.catalogUrl, signers: catalogSigners, threshold: c.updates.threshold, minVersions: { engine: c.release } },
    approvals: { passkeys: "/var/lib/activeledger/agent-share/passkeys.json", rpId, origins, approvers: [], thresholds: { update: n, rollback: n } },
    node: { stop: [systemctl, "--user", "stop", "activeledger"], start: [systemctl, "--user", "start", "activeledger"], log: `${c.nodeDir}/log/activeledger.jsonl`, logFormat: "json", pidFile: `${c.nodeDir}/.PID` },
    health: { logFailCodes: ["EADDRINUSE"] },
    registryExtraHosts: ["codeload.github.com"],
  };
  if (c.windows) u.approvals.actionWindows = { timezone: c.windows.timezone, windows: c.windows.windows };
  if (c.profile) u.profile = { file: "/etc/activeledger/profile.json", signers: profileSigners, threshold: c.profile.threshold };
  out("update.json", json(u));
  out("updater.npmrc", "registry=https://registry.npmjs.org/\n");
  out("activeupdate.service", [
    "[Unit]", "Description=Activeledger updater", "After=network-online.target", "", "[Service]",
    `User=${c.nodeUser}`, `Group=${nodeGroup}`, "SupplementaryGroups=al-agent", "RuntimeDirectory=activeledger", "RuntimeDirectoryMode=0755",
    `Environment=XDG_RUNTIME_DIR=/run/user/${nodeUid}`,
    `ExecStart=${nodeBin} ${updateJs} start --config /etc/activeledger/update.json`,
    "NoNewPrivileges=yes", "ProtectSystem=strict", "ReadWritePaths=/opt/activeledger /var/lib/activeledger/update /run/activeledger",
    "PrivateTmp=yes", "Restart=on-failure", "", "[Install]", "WantedBy=multi-user.target", ""].join("\n"));
  if (c.profile) out("profile.url", c.profile.url);
}

if (c.setup) out("setup.json", json(c.setup));
const setOp = (key) => c.setup !== null && c.setup.ops.some((o) => o.op === "set" && o.key === key && o.value === true);
const others = c.setup === null ? 0 : c.setup.ops.filter((o) => o.op === "neighbour.add").length;

const steps = ["Next steps", ""];
let k = 1;
const add = (s) => steps.push(`${k++}. ${s}`);
if (!setOp("dashboard.enabled")) add(`In the node's config.json, as ${c.nodeUser}, set:\n   "dashboard": {"enabled": true, "agentShare": "/var/lib/activeledger/agent-share"}\n   then ${c.setup ? "start" : "restart"} the node.`);
if (wantAgent) {
  if (tlsOn) {
    if (c.tls.mode === "local-ca") add("Trust the agent's CA on each device you sign in from: export it with\n   sudo -u al-agent activeagent tls-ca-export --config /etc/activeledger/agent.json --format mobileconfig|der|pem --out <file>\n   move it by a channel you control, and before you trust it compare its SHA-256 fingerprint with the\n   'CA SHA-256 fingerprint' line of tls-info (printed below). See the guide: Reaching it from another device.");
    if (c.tls.mode === "self-signed") add("The browser will warn. Before you go on, compare the certificate's SHA-256 fingerprint in the browser's own\n   details with the one tls-info prints below. Use this only on a network you control.");
    add(`Open https://${h0}${port === 443 ? "" : ":" + port}/ and claim the node with the claim code you wrote down from the wizard.\n   ${h0} must resolve to this host on your network.${loopback(host) ? "" : `\n   Open port ${port} on this host for your own devices only, where the firewall can limit it.`}`);
  } else {
    add(`From your own machine: ssh -L ${port}:${v6words(host) ? `[${host}]` : host}:${port} <this host>\n   then open http://localhost:${port}/ and claim the node with the claim code you wrote down from the wizard.`);
  }
}
if (wantUpdater) add("The updater is installed but not enabled: it needs the node's id and an approver pinned after the claim.\n   Set nodeId in /etc/activeledger/update.json, pin your passkey (guide: Updates, 'Pin who may approve'),\n   set \"enabled\": true, then: sudo systemctl enable --now activeupdate");
if (wantAgent) add("To change neighbours and settings from the dashboard, pin who may approve in /etc/activeledger/config-policy.json\n   and give those owners the approve and config roles (guide: Neighbours and settings). Until then such a change is refused on this host.");
if (others) add(`Give each other node's owner this node's entry (printed above, starting {"op":"neighbour.key"; run this\n   installer again to see it again) and add theirs: as ${c.nodeUser}, in ${c.nodeDir}, run\n   activeledger config apply --local <file>\n   The guide shows the file (Install with one command, 'Adding the other nodes' keys').\n   The node does not start until the keys of all ${others} other nodes are in.`);
if (c.setup) add(`Start the node, as ${c.nodeUser}, in ${c.nodeDir}. This installer does not start it.`);
steps.push("", `Node ${c.name}. The install log is /var/log/activeledger-dashboard-install.log.`, "");
out("next-steps.txt", steps.join("\n"));

const v = {
  NODE_DIR: c.nodeDir, NODE_USER: c.nodeUser, NODE_GROUP: nodeGroup, WANT_AGENT: wantAgent ? 1 : 0, WANT_UPDATER: wantUpdater ? 1 : 0,
  LOW_PORT: lowPort ? 1 : 0, TLS_ON: tlsOn ? 1 : 0, SETUP: c.setup ? 1 : 0, PROFILE: c.profile ? 1 : 0, PROFILE_SHA: c.profile ? c.profile.sha256 : "none",
  NPM_ROOT: npmRoot, NODE_BIN: nodeBin, EXPIRES: c.expires,
};
out("vars", Object.entries(v).map(([key, val]) => `${key}=${val}\n`).join(""));
process.stdout.write(`config ok: node ${c.name}, components ${c.components.join("+")}, ${host}:${port}, tls ${c.tls.mode}, expires ${c.expires}\n`);
NODE

NODE_DIR='' NODE_USER='' NODE_GROUP='' WANT_AGENT='' WANT_UPDATER='' SETUP='' LOW_PORT='' TLS_ON='' PROFILE='' PROFILE_SHA='' NPM_ROOT='' NODE_BIN='' EXPIRES=''
while IFS='=' read -r k v; do
  case $v in *[!A-Za-z0-9._/:-]*) die "unexpected value from the config check" ;; esac
  case $k in
    NODE_DIR) NODE_DIR=$v ;; NODE_USER) NODE_USER=$v ;; NODE_GROUP) NODE_GROUP=$v ;;
    WANT_AGENT) WANT_AGENT=$v ;; WANT_UPDATER) WANT_UPDATER=$v ;; LOW_PORT) LOW_PORT=$v ;; TLS_ON) TLS_ON=$v ;;
    SETUP) SETUP=$v ;; PROFILE) PROFILE=$v ;; PROFILE_SHA) PROFILE_SHA=$v ;; NPM_ROOT) NPM_ROOT=$v ;; NODE_BIN) NODE_BIN=$v ;; EXPIRES) EXPIRES=$v ;;
    *) die "unexpected output from the config check" ;;
  esac
done < "$WORK/stage/vars"
[ -n "$NODE_DIR" ] && [ -n "$NPM_ROOT" ] && [ -n "$NODE_BIN" ] || die "the config check gave no result"
S="$WORK/stage"

[ "$DRY" = 1 ] && say "Dry run: nothing is changed. These are the steps a real run would take."
logline "+ $(ts) install start, config sha256 $got"

# The node's own command, run as the node's user in the node's folder. The
# agent must be able to read .PID, so not this script's umask; the setup
# closes config.json, and .identity is made closed.
as_node() {
  (cd "$P$NODE_DIR" && umask 022 && exec runuser -u "$NODE_USER" -- "$NODE_BIN" "$ENGINE" "$@") < /dev/null
}
ENGINE=
if [ "$SETUP" = 1 ]; then
  check_node_dir
  ENGINE="$NPM_ROOT/@activeledger/activeledger/lib/index.js"
  if [ ! -f "$ENGINE" ]; then
    en=$(command -v activeledger || true)
    [ -n "$en" ] || die "the engine is not installed: npm install -g @activeledger/activeledger@$AL_RELEASE_VERSION, then run this again"
    ENGINE=$(realpath -e -- "$en") || die "cannot resolve $en"
  fi
  # Before anything is changed: an engine from before this command cannot do the setup
  if [ "$DRY" = 0 ]; then
    case "$(as_node help config 2>&1 || true)" in
      *"Usage: activeledger config "*) ;;
      *) die "the installed engine has no config command, or $NODE_USER cannot run it: install @activeledger/activeledger@$AL_RELEASE_VERSION first" ;;
    esac
  fi
fi

# An earlier agent.json's allowFrom, trustedProxies and stricter thresholds are
# kept. Its other settings that this config does not carry are named, as the
# new file leaves them out. Before anything is changed
AGENT_JSON=/etc/activeledger/agent.json
if [ "$WANT_AGENT" = 1 ] && { [ -e "$P$AGENT_JSON" ] || [ -L "$P$AGENT_JSON" ]; }; then
  [ ! -L "$P$AGENT_JSON" ] || die "$AGENT_JSON is a symbolic link; refused"
  if [ "$DRY" = 1 ] && [ ! -r "$P$AGENT_JSON" ]; then
    warn "cannot read $AGENT_JSON as this user, so this dry run does not show what a real run keeps from it"
  else
    node -e '
const fs = require("fs"), [old, dir] = process.argv.slice(1);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const write = (name, v) => fs.writeFileSync(dir + "/" + name, JSON.stringify(v, null, 2) + "\n");
const was = read(old), now = read(dir + "/agent.json"), policy = read(dir + "/config-policy.json");
if (!isObj(was)) process.exit(1);
const kept = [], old1 = was.approvalThresholds ?? {};
if (!isObj(old1) || !Object.values(old1).every((n) => Number.isInteger(n) && n >= 1)) process.exit(1);
for (const [k, n] of Object.entries(old1)) {
  if (n > (now.approvalThresholds[k] ?? 1)) kept.push("approvalThresholds." + k + " (" + n + ")");
  now.approvalThresholds[k] = Math.max(n, now.approvalThresholds[k] ?? 1);
}
for (const k of ["allowFrom", "trustedProxies"]) {
  if (was[k] === undefined) continue;
  if (!Array.isArray(was[k])) process.exit(1);
  now[k] = was[k];
  if (was[k].length) kept.push(k);
}
const left = Object.keys(was).filter((k) => !(k in now));
if (isObj(was.tls)) left.push(...Object.keys(was.tls).filter((k) => !(k in now.tls)).map((k) => "tls." + k));
policy.approvals.thresholds = now.approvalThresholds;
write("agent.json", now);
write("config-policy.json", policy);
const names = (l) => l.join(", ").replace(/[^ -~]/g, "?");
fs.writeFileSync(dir + "/agent-kept", names(kept));
fs.writeFileSync(dir + "/agent-left", names(left));' "$P$AGENT_JSON" "$S" 2>/dev/null || die "$AGENT_JSON cannot be read, so its settings would be lost: correct it or move it away, then run this again. Nothing was changed"
    [ ! -s "$S/agent-kept" ] || say "Kept from the existing $AGENT_JSON: $(cat "$S/agent-kept")"
    [ ! -s "$S/agent-left" ] || warn "the existing $AGENT_JSON has settings this config does not carry, and the new file leaves them out: $(cat "$S/agent-left"). The old file is kept beside it as agent.json.bak-<time>: add back the settings you still need, then restart activeagent"
  fi
fi

# An earlier policy's approvers and action windows are kept: only the
# administrator changes them. Of its thresholds and cancel time and this
# config's, the stricter is kept, so no re-run lowers one. Before anything is changed
POLICY=/etc/activeledger/config-policy.json
if [ "$WANT_AGENT" = 1 ] && [ -f "$P$POLICY" ] && [ ! -L "$P$POLICY" ]; then
  node -e '
const fs = require("fs"), { isDeepStrictEqual } = require("util"), [old, stage] = process.argv.slice(1);
const was = JSON.parse(fs.readFileSync(old, "utf8")).approvals;
if (!Array.isArray(was.approvers)) process.exit(1);
const next = JSON.parse(fs.readFileSync(stage, "utf8"));
const now = next.approvals, differ = [];
// As the command reads them: one owner, and 60 seconds, when the file does not say
const old1 = was.thresholds ?? {}, wait = was.cancelSeconds ?? 60;
if (![wait, ...Object.values(old1)].every((n) => Number.isInteger(n) && n >= 0)) process.exit(1);
const actions = [...new Set([...Object.keys(now.thresholds), ...Object.keys(old1)])];
if (actions.some((a) => (old1[a] ?? 1) !== (now.thresholds[a] ?? 1))) differ.push("thresholds");
if (wait !== now.cancelSeconds) differ.push("cancelSeconds");
if (!isDeepStrictEqual(was.actionWindows, now.actionWindows)) differ.push("actionWindows");
now.thresholds = Object.fromEntries(actions.map((a) => [a, Math.max(old1[a] ?? 1, now.thresholds[a] ?? 1)]));
now.cancelSeconds = Math.max(wait, now.cancelSeconds);
for (const k of ["approvers", "agentUser", "breakGlass", "actionWindows"]) {
  if (was[k] === undefined) delete now[k];
  else now[k] = was[k];
}
fs.writeFileSync(stage, JSON.stringify(next, null, 2) + "\n");
process.stdout.write(differ.join(", "));' "$P$POLICY" "$S/config-policy.json" > "$WORK/policy-differs" 2>/dev/null || die "$POLICY cannot be read, so its approvers would be lost: correct it or move it away, then run this again. Nothing was changed"
  [ ! -s "$WORK/policy-differs" ] || warn "$POLICY differed from this config, and so from agent.json, in: $(cat "$WORK/policy-differs"). It keeps the stricter of each threshold and cancel time, and its own action windows. A config change must meet both files: make the two say the same"
fi

# The agent's user
if getent passwd al-agent >/dev/null 2>&1; then
  same "user al-agent"
else
  step "create user al-agent (system, no home, no login shell, own group)"
  if [ "$DRY" = 0 ]; then
    useradd --system --no-create-home --shell /usr/sbin/nologin --user-group al-agent
    manifest_add "user al-agent"
  fi
fi

# Folders, as in the guide (Turn it on, Updates)
ensure_dir /etc/activeledger root root 0755 1 root
if [ -d "$P/var/lib/activeledger" ]; then
  same "dir /var/lib/activeledger (checked: root-owned, not writable by group or others)"
else
  ensure_dir /var/lib/activeledger root root 0755 1 root
fi
make_manifest_dir
if [ "$WANT_AGENT" = 1 ]; then
  ensure_dir "$NODE_DIR/owner" "$NODE_USER" al-agent 2750 0 node
  ag="$P$NODE_DIR/agent"; give_back=0
  manifest_add "agent-dir $NODE_DIR/agent"
  if [ ! -L "$ag" ] && [ -d "$ag" ] && [ "$(stat -c %u -- "$ag")" = "$ROOT_UID" ] && [ -f "$ag/$KEPT_MARK" ]; then
    check_node_dir
    give_back=1
    step "give $NODE_DIR/agent and everything in it back to al-agent (an uninstall gave it to root)"
    [ "$DRY" = 1 ] || own_tree "$ag" al-agent al-agent give || die "$NODE_DIR/agent was not given back to al-agent"
  fi
  # A dry run has not given it back
  [ "$DRY$give_back" = 11 ] || ensure_dir "$NODE_DIR/agent" al-agent al-agent 0700 0 node
  nm=$(stat -c %a "$P$NODE_DIR")
  if [ $(( 0$nm & 1 )) -eq 1 ]; then
    same "dir $NODE_DIR lets others pass through (o+x)"
  else
    step "chmod o+x $NODE_DIR"
    [ "$DRY" = 1 ] || fix_obj "$P$NODE_DIR" - - +x dir 0
  fi
fi
if [ "$SETUP" = 1 ]; then
  if [ ! -e "$P$NODE_DIR/config.json" ] || [ ! -e "$P$NODE_DIR/.identity" ]; then
    step "run activeledger --setup-only in $NODE_DIR as $NODE_USER"
    if [ "$DRY" = 0 ]; then
      as_node --setup-only > "$WORK/setup-only.log" 2>&1 || { cat "$WORK/setup-only.log" >&2; die "activeledger --setup-only failed"; }
    fi
  fi
  if [ "$DRY" = 1 ]; then
    step "run activeledger config apply --setup in $NODE_DIR as $NODE_USER, with this file"
    cat "$S/setup.json"
  else
    # A folder of root's that only the node's group may read, removed at the end
    SETUP_DIR=$(mktemp -d /tmp/al-setup.XXXXXXXX)
    cat "$S/setup.json" > "$SETUP_DIR/setup.json"
    chown root:"$NODE_GROUP" "$SETUP_DIR" "$SETUP_DIR/setup.json"
    chmod 0640 "$SETUP_DIR/setup.json"
    chmod 0750 "$SETUP_DIR"
    as_node config apply --setup "$SETUP_DIR/setup.json" --yes > "$WORK/apply.log" 2>&1 || { cat "$WORK/apply.log" >&2; die "the node's setup was not applied. If this node is already set up, choose 'Already set up' in the wizard"; }
    if grep -q "already applied" "$WORK/apply.log"; then
      same "the node's config in $NODE_DIR (this setup is already applied)"
    else
      step "ran activeledger config apply --setup in $NODE_DIR as $NODE_USER"
    fi
    cat "$WORK/apply.log"
  fi
fi
# The agent's passkey copy and approved config changes, for the node's user to read
ensure_dir /var/lib/activeledger/agent-share al-agent al-agent 0755 1 root
if [ "$WANT_UPDATER" = 1 ]; then
  ensure_dir /opt/activeledger "$NODE_USER" "$NODE_GROUP" 0755 1 root
  ensure_dir /var/lib/activeledger/update "$NODE_USER" "$NODE_GROUP" 0700 1 root
fi

# npm packages, pinned by version and sha512. The release tarball's
# npm-shrinkwrap.json pins the whole dependency tree npm installs.
mkdir "$WORK/pack"
npm_pin() {
  np_pin=$1
  if [ -z "$np_pin" ]; then
    [ "$DRY" = 1 ] || die "no npm pin in this installer"
    step "install npm $2 (no pin: this installer is not a stamped release)"
    return 0
  fi
  np_pv=${np_pin%% *}; np_int=${np_pin#* }; np_pkg=${np_pv%@*}; np_ver=${np_pv##*@}
  np_have=$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version))}catch{}' "$NPM_ROOT/$np_pkg/package.json")
  # The pinned version already there is checked too: its files are compared
  # with the checked tarball's, and it is installed again when they differ
  if [ "$np_have" = "$np_ver" ]; then
    if [ "$DRY" = 1 ]; then say "+ $(ts) would check npm $np_pkg@$np_ver (installed) against sha512 $np_int"; return 0; fi
  else
    step "install npm $np_pkg@$np_ver (checked against sha512 $np_int)"
    [ "$DRY" = 0 ] || return 0
  fi
  np_d="$WORK/pack/$(printf '%s' "$np_pkg" | tr -c 'A-Za-z0-9' _)"
  mkdir "$np_d"
  npm_clean pack "$np_pkg@$np_ver" --pack-destination "$np_d" >/dev/null
  set -- "$np_d"/*.tgz
  [ $# -eq 1 ] && [ -f "$1" ] || die "npm pack gave no single tarball for $np_pkg@$np_ver"
  np_got=$(node -e 'process.stdout.write("sha512-"+require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64"))' "$1")
  [ "$np_got" = "$np_int" ] || die "$np_pkg@$np_ver: the tarball's sha512 is not the pinned one; nothing installed"
  if [ "$np_have" = "$np_ver" ]; then
    mkdir "$np_d/x"
    tar -xzf "$1" -C "$np_d/x" || die "$np_pkg@$np_ver: cannot read the checked tarball"
    # Every file of the package (its dependencies are pinned by the shrinkwrap)
    if node -e '
const fs = require("fs"), path = require("path");
const walk = (d, rel = "") => { for (const n of fs.readdirSync(path.join(d, rel))) { const r = path.join(rel, n); const st = fs.lstatSync(path.join(d, r));
  if (st.isDirectory()) walk(d, r); else if (!st.isFile()) process.exit(1);
  else { let other; try { other = fs.readFileSync(path.join(process.argv[2], r)); } catch { process.exit(1); } if (!other.equals(fs.readFileSync(path.join(d, r)))) process.exit(1); } } };
walk(process.argv[1]);' "$np_d/x/package" "$NPM_ROOT/$np_pkg"; then
      same "npm $np_pkg@$np_ver (its files match the checked tarball)"
      return 0
    fi
    step "install npm $np_pkg@$np_ver again: its files differ from the checked tarball (sha512 $np_int)"
  fi
  npm_clean install -g --ignore-scripts "$1" >/dev/null
  [ -n "$np_have" ] || manifest_add "npm $np_pkg"
}
[ "$WANT_AGENT" = 0 ] || npm_pin "$AL_PIN_AGENT" @activeledger/activeagent
[ "$WANT_UPDATER" = 0 ] || npm_pin "$AL_PIN_UPDATER" @activeledger/activeupdate

# Config files and units
AGENT_CHANGED=0
UNITS_CHANGED=0
if [ "$WANT_AGENT" = 1 ]; then
  FILE_CHANGED=0; put_file "$S/agent.json" /etc/activeledger/agent.json root al-agent 0640; [ "$FILE_CHANGED" = 0 ] || AGENT_CHANGED=1
  [ "$DRY" = 0 ] || { say "--- /etc/activeledger/agent.json"; cat "$S/agent.json"; }
  put_file "$S/config-policy.json" /etc/activeledger/config-policy.json root root 0644
  [ "$DRY" = 0 ] || { say "--- /etc/activeledger/config-policy.json"; cat "$S/config-policy.json"; }
  FILE_CHANGED=0; put_file "$S/activeagent.service" /etc/systemd/system/activeagent.service root root 0644
  [ "$FILE_CHANGED" = 0 ] || { AGENT_CHANGED=1; UNITS_CHANGED=1; }
  if [ "$LOW_PORT" = 1 ]; then
    FILE_CHANGED=0; put_file "$S/activeagent.socket" /etc/systemd/system/activeagent.socket root root 0644
    [ "$FILE_CHANGED" = 0 ] || { AGENT_CHANGED=1; UNITS_CHANGED=1; }
  elif [ -f "$P/etc/systemd/system/activeagent.socket" ]; then
    if in_manifest "file /etc/systemd/system/activeagent.socket"; then
      step "remove unit activeagent.socket (the port is 1024 or above now)"
      if [ "$DRY" = 0 ]; then
        systemctl disable --now activeagent.socket || warn "could not stop activeagent.socket"
        rm -f "$P/etc/systemd/system/activeagent.socket"
      fi
      UNITS_CHANGED=1; AGENT_CHANGED=1
    else
      warn "/etc/systemd/system/activeagent.socket exists and was not made by this installer: left alone"
    fi
  fi
fi
if [ "$WANT_UPDATER" = 1 ]; then
  put_file "$S/update.json" /etc/activeledger/update.json root "$NODE_GROUP" 0640
  [ "$DRY" = 0 ] || { say "--- /etc/activeledger/update.json"; cat "$S/update.json"; }
  put_file "$S/updater.npmrc" /etc/activeledger/updater.npmrc root root 0644
  FILE_CHANGED=0; put_file "$S/activeupdate.service" /etc/systemd/system/activeupdate.service root root 0644
  [ "$FILE_CHANGED" = 0 ] || UNITS_CHANGED=1
  if [ "$PROFILE" = 1 ]; then
    url=$(cat "$S/profile.url")
    if [ "$DRY" = 1 ]; then
      say "+ $(ts) would download the operator profile from $url and check sha256 $PROFILE_SHA"
    else
      curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 -o "$WORK/profile.json" "$url" || die "could not download the operator profile"
      pg=$(sha256sum "$WORK/profile.json" | cut -d' ' -f1)
      [ "$pg" = "$PROFILE_SHA" ] || die "the operator profile's sha256 is $pg, the config says $PROFILE_SHA; not installed"
      put_file "$WORK/profile.json" /etc/activeledger/profile.json root root 0644
    fi
  fi
fi

if [ "$UNITS_CHANGED" = 1 ]; then
  step "run systemctl daemon-reload"
  [ "$DRY" = 1 ] || systemctl daemon-reload
fi
if [ "$WANT_AGENT" = 1 ]; then
  units=activeagent.service
  [ "$LOW_PORT" = 0 ] || units="activeagent.socket activeagent.service"
  for u in $units; do
    if systemctl is-enabled --quiet "$u" 2>/dev/null && systemctl is-active --quiet "$u" 2>/dev/null; then
      if [ "$AGENT_CHANGED" = 1 ]; then
        step "restart unit $u"
        [ "$DRY" = 1 ] || systemctl restart "$u"
      else
        same "unit $u enabled and running"
      fi
    else
      step "enable and start unit $u"
      [ "$DRY" = 1 ] || systemctl enable --now "$u"
    fi
  done
fi
# An agent that stops at once is active for a moment and then waits to be
# started again, so it must be seen running three times, a second apart
AGENT_DOWN=0
if [ "$WANT_AGENT" = 1 ] && [ "$DRY" = 0 ]; then
  i=0; up=0
  while [ "$up" -lt 3 ] && [ "$i" -lt 15 ]; do
    i=$((i + 1))
    sleep 1
    if systemctl is-active --quiet activeagent.service 2>/dev/null; then up=$((up + 1)); else up=0; fi
  done
  [ "$up" -ge 3 ] || AGENT_DOWN=1
fi
[ "$WANT_UPDATER" = 0 ] || say "The updater's unit is installed and not enabled: see the next steps."

if [ "$WANT_AGENT" = 1 ] && [ "$TLS_ON" = 1 ]; then
  if [ "$DRY" = 1 ]; then
    say "+ $(ts) would show the agent's certificate details (tls-info)"
  else
    i=0
    until runuser -u al-agent -- "$NODE_BIN" "$NPM_ROOT/@activeledger/activeagent/lib/index.js" tls-info --config /etc/activeledger/agent.json; do
      i=$((i + 1))
      [ "$i" -lt 5 ] || { warn "tls-info did not answer; run it again in a moment: sudo -u al-agent activeagent tls-info --config /etc/activeledger/agent.json"; break; }
      sleep 1
    done
  fi
fi

[ "$NEED_FIX" = 0 ] || warn "some folders in the node's folder are not as the guide says (see above): check them, then run again with --fix-modes"
say ""
cat "$S/next-steps.txt"
say "config sha256 $got, expires $EXPIRES"
if [ "$AGENT_DOWN" = 1 ]; then
  logline "+ $(ts) install done, but activeagent.service does not stay running"
  die "everything is installed, but activeagent.service does not stay running. See why with: sudo journalctl -u activeagent -n 30. Correct it, then: sudo systemctl restart activeagent"
fi
if [ "$DRY" = 1 ]; then say "Dry run done: nothing was changed."; elif [ "$CHANGED" = 0 ]; then say "Everything was already in place: nothing changed."; fi
logline "+ $(ts) install done"
