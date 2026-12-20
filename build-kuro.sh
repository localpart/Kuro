#!/usr/bin/env bash
set -euo pipefail
umask 022

# ============================================================
# Kuro OS builder (fixed)
#   - Fixes oh-my-posh "not an executable file" (archiso resets file modes
#     -> modes are now declared in profiledef.sh file_permissions)
#   - Fixes systemd-nsresourced / tmpfiles boot hang (systemd 262)
#   - Intaanetto (Firefox WebDriver BiDi)
#   - fastfetch with 黒 (Kuro) LazyVim-style block logo (black/gray/white)
#   - Oh My Posh + Nerd Fonts via kmscon
#   - archinstall + `kuro-install` wrapper (installs, then applies Kuro look)
#   - Working pacman (mirrorlist + keyring + reflector)
#   - Custom Nord-dark "NIGHTFALL" GRUB theme (UEFI / GRUB boot mode)
# Run as root:  sudo ./build-kuro.sh
# ============================================================

if [ "${EUID}" -ne 0 ]; then
    echo "ERROR: run as root (sudo ./build-kuro.sh) - pacman and mkarchiso need it." >&2
    exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_HOME="${HOME}"
if [ -n "${SUDO_USER:-}" ]; then
    REAL_HOME="$(getent passwd "${SUDO_USER}" | cut -d: -f6)"
fi
WORKDIR="${KURO_WORKDIR:-${REAL_HOME}/kuro-build}"
PROFILE_DIR="${WORKDIR}/kuro-profile"
OUT_DIR="${WORKDIR}/out"
ISO_NAME="kuro"

# ---------- 0. Pre-flight ----------
AVAIL_KB=$(df --output=avail "$(dirname "${WORKDIR}")" | tail -1 | tr -d ' ')
if [ "${AVAIL_KB}" -lt 8388608 ]; then
    echo "ERROR: Less than 8 GB free on the filesystem for ${WORKDIR}." >&2
    exit 1
fi

# FIX: node must be installed BEFORE `node --check` is used below, and use -Syu
# (a bare -Sy followed by an install is an unsupported partial upgrade on Arch).
pacman -Syu --needed --noconfirm archiso git nodejs npm zip grub ttf-dejavu \
    ttf-iosevka-nerd python

# ---------- 0b. Locate intaanetto.js ----------
INTAA_JS=""
for cand in \
    "${SCRIPT_DIR}/intaanetto.js" \
    "${REAL_HOME}/intaanetto.js" \
    "${REAL_HOME}/.intaanetto/intaanetto.js" \
    "/home/arch/.intaanetto/intaanetto.js"
do
    if [ -f "${cand}" ] && node --check "${cand}" >/dev/null 2>&1; then
        INTAA_JS="${cand}"
        break
    fi
done

if [ -z "${INTAA_JS}" ]; then
    echo "ERROR: No complete, valid intaanetto.js found next to build-kuro.sh." >&2
    exit 1
fi

# Keep a copy outside WORKDIR (rm -rf below would delete it if it lived there)
INTAA_TMP="$(mktemp /tmp/intaanetto.XXXXXX.js)"
cp "${INTAA_JS}" "${INTAA_TMP}"
trap 'rm -f "${INTAA_TMP}"' EXIT
# Without a shebang the file cannot run as `intaanetto`
if ! head -n1 "${INTAA_TMP}" | grep -q '^#!'; then
    sed -i '1i #!/usr/bin/env node' "${INTAA_TMP}"
fi

rm -rf "${WORKDIR}"
mkdir -p "${WORKDIR}" "${OUT_DIR}"

# ---------- 1. Copy baseline profile ----------
cp -r /usr/share/archiso/configs/baseline "${PROFILE_DIR}"
A="${PROFILE_DIR}/airootfs"

# ---------- 1b. Strip VM guest packages ----------
for pkg in cloud-init hyperv open-vm-tools pv qemu-guest-agent virtualbox-guest-utils-nox; do
    sed -i "/^${pkg}\$/d" "${PROFILE_DIR}/packages.x86_64"
done

# ---------- 2. Append packages ----------
cat >> "${PROFILE_DIR}/packages.x86_64" <<'EOF'

# --- Kuro additions ---
iptables
jack2
fastfetch
git
nano
nodejs
npm
fish
firefox
sudo
networkmanager
openssh
vim
curl
wget
htop
tree
cmatrix
yazi

# --- Console + fonts for Nerd Font rendering ---
kmscon
pango
fontconfig
ttf-dejavu
ttf-jetbrains-mono-nerd
ttf-nerd-fonts-symbols-mono
terminus-font
kbd

# --- Installer (archinstall + everything it shells out to) ---
archinstall
python
arch-install-scripts
dosfstools
e2fsprogs
btrfs-progs
xfsprogs
parted
gptfdisk
cryptsetup
lvm2
efibootmgr

# --- Pacman live-environment support ---
reflector
archlinux-keyring
EOF

# ---------- 3. Profile metadata ----------
sed -i 's/^iso_name=.*/iso_name="kuro"/' "${PROFILE_DIR}/profiledef.sh"
sed -i 's/^iso_label=.*/iso_label="KURO"/' "${PROFILE_DIR}/profiledef.sh"
sed -i 's/^iso_publisher=.*/iso_publisher="Kuro <https:\/\/github.com\/Vinzcoder\/Intanneto>"/' "${PROFILE_DIR}/profiledef.sh"
sed -i 's/^iso_application=.*/iso_application="Kuro"/' "${PROFILE_DIR}/profiledef.sh"

# FIX (root cause of the oh-my-posh error): mkarchiso copies airootfs with
# --no-preserve=mode, so chmod on the host is lost. Modes must be declared here.
cat >> "${PROFILE_DIR}/profiledef.sh" <<'EOF'

file_permissions+=(
  ["/usr/local/bin/oh-my-posh"]="0:0:755"
  ["/usr/local/bin/intaanetto"]="0:0:755"
  ["/usr/local/bin/kuro-install"]="0:0:755"
  ["/root/customize_airootfs.sh"]="0:0:755"
  ["/etc/sudoers.d/10-wheel"]="0:0:440"
)
EOF

# GRUB is only used by the UEFI boot modes. Make sure the profile uses it there.
python3 - "${PROFILE_DIR}/profiledef.sh" <<'PYBOOT'
import re, sys
p = sys.argv[1]
s = open(p).read()
m = re.search(r"^bootmodes=\(.*?\)", s, re.S | re.M)
if m and "uefi-x64" not in m.group(0):      # new style names (archiso >= 79)
    s = s[:m.start()] + "bootmodes=('bios.syslinux' 'uefi.grub')" + s[m.end():]
    open(p, "w").write(s)
    print("[kuro] bootmodes -> bios.syslinux + uefi.grub")
elif m:                                       # legacy names (archiso < 79)
    s = s[:m.start()] + "bootmodes=('bios.syslinux.mbr' 'bios.syslinux.eltorito' 'uefi-x64.grub.esp' 'uefi-x64.grub.eltorito')" + s[m.end():]
    open(p, "w").write(s)
    print("[kuro] legacy bootmodes -> syslinux + uefi-x64 grub")
PYBOOT

# ---------- 4. Direct files into airootfs ----------
mkdir -p "${A}/usr/local/bin" "${A}/usr/share/kuro" "${A}/root" \
         "${A}/etc/skel/.config/fastfetch" "${A}/root/.config/fastfetch" \
         "${A}/etc/fish" "${A}/etc/kmscon" "${A}/etc/fonts/conf.d" \
         "${A}/etc/pacman.d" "${A}/etc/sudoers.d" "${A}/etc/systemd/system"

install -Dm755 "${INTAA_TMP}" "${A}/usr/local/bin/intaanetto"
ln -sf intaanetto "${A}/usr/local/bin/intanneto"

# --- 4a. Intaanetto homeconfig.json ---
cat > "${A}/usr/share/kuro/homeconfig.json" <<'INTAA_CFG'
{
  "logo": {
    "text": "INTAANETTO",
    "font": "shadow",
    "colors": ["#303030","#484848","#787878","#a8a8a8","#c0c0c0","#c9c9c9"]
  },
  "theme": {
    "accent": "#ffffff",
    "border": "#c0c0c0",
    "text": "#a8a8a8",
    "dim": "#a8a8a8"
  },
  "preset": "custom",
  "search": {
    "engine": "custom",
    "custom": "https://search.tiago.zip/?q="
  },
  "greeting": "No trackers. Just a calmer internet.",
  "searchHint": "Search the web...   (S)",
  "adblock": true,
  "exceptions": [],
  "show": {
    "keys": true,
    "stats": true,
    "localIndex": true
  },
  "shortcuts": []
}
INTAA_CFG

# --- 4b. Oh My Posh config ---
# FIX: the memory segment used sprig `div`, which does INTEGER division
# (showed "0/3GB"). `divf` + printf gives real GB values.
cat > "${A}/usr/share/kuro/oh-my-posh.json" <<'OMP_CFG'
{
  "$schema": "https://raw.githubusercontent.com/JanDeDobbeleer/oh-my-posh/main/themes/schema.json",
  "transient_prompt": { "template": "\ue285 ", "foreground": "#E0E0E0", "background": "transparent" },
  "upgrade": { "source": "cdn", "interval": "168h", "auto": false, "notice": false },
  "console_title_template": "{{ .Folder }}",
  "blocks": [
    {
      "type": "prompt", "alignment": "left",
      "segments": [
        {
          "options": { "macos": "\uf179 ", "ubuntu": "\uf31b ", "windows": "\ue62a " },
          "leading_diamond": "\ue0b2", "trailing_diamond": "<transparent,#FFFFFF>\ue0b2</>",
          "template": " {{ if .WSL }}WSL at {{ end }}{{.Icon}}",
          "foreground": "#111111", "background": "#FFFFFF", "type": "os", "style": "diamond"
        },
        {
          "leading_diamond": "\ue0b2", "trailing_diamond": "<transparent,#E0E0E0>\ue0b2</>",
          "template": "\uf489 {{ .Name }}",
          "foreground": "#111111", "background": "#E0E0E0", "type": "shell", "style": "diamond"
        },
        {
          "leading_diamond": "\ue0b2", "trailing_diamond": "<transparent,#4A4A4A>\ue0b2</>",
          "template": "\ue266 MEM: {{ round .PhysicalPercentUsed .Precision }}% | {{ printf \"%.1f\" (divf (sub .PhysicalTotalMemory .PhysicalAvailableMemory) 1073741824) }}/{{ printf \"%.1f\" (divf .PhysicalTotalMemory 1073741824) }}GB \ue266 ",
          "foreground": "#F5F5F5", "background": "#4A4A4A", "type": "sysinfo", "style": "diamond"
        },
        {
          "options": { "style": "roundrock", "threshold": 0 },
          "leading_diamond": "\ue0b2", "trailing_diamond": "\ue0b0",
          "template": " {{ .FormattedMs }} ",
          "foreground": "#CCCCCC", "background": "#222222", "type": "executiontime", "style": "diamond"
        }
      ],
      "newline": true
    },
    {
      "type": "prompt", "alignment": "right",
      "segments": [
        {
          "options": { "branch_icon": "\ue725 " },
          "leading_diamond": "\ue0b2", "trailing_diamond": "\ue0b0",
          "template": " {{ .UpstreamIcon }}{{ .HEAD }}{{if .BranchStatus }} {{ .BranchStatus }}{{ end }}{{ if .Working.Changed }} \uf044 {{ .Working.String }}{{ end }}{{ if and (.Working.Changed) (.Staging.Changed) }} |{{ end }}{{ if .Staging.Changed }} \uf046 {{ .Staging.String }}{{ end }}{{ if gt .StashCount 0 }} \ueb4b {{ .StashCount }}{{ end }} ",
          "foreground": "#111111", "background": "#D4D4D4", "type": "git", "style": "diamond"
        }
      ]
    },
    {
      "type": "prompt", "alignment": "left",
      "segments": [
        { "template": "\u256d\u2500", "foreground": "#777777", "type": "text", "style": "plain" },
        { "options": { "time_format": "15:04" }, "template": " \u2665 {{ .CurrentDate | date .Format }} |", "foreground": "#A0A0A0", "type": "time", "style": "plain" },
        { "template": " \uf292 ", "foreground": "#FFFFFF", "type": "root", "style": "plain" },
        { "options": { "folder_icon": "\uf07b ", "folder_separator_icon": " \uf061 ", "home_icon": "\ueb06 " }, "template": " {{ .Path }} ", "foreground": "#E5E5E5", "type": "path", "style": "plain" }
      ],
      "newline": true
    },
    {
      "type": "prompt", "alignment": "left",
      "segments": [
        { "options": { "always_enabled": true }, "template": "\u2570\u2500 ", "foreground": "#777777", "type": "status", "style": "plain" }
      ],
      "newline": true
    }
  ],
  "version": 4
}
OMP_CFG
python3 -c "import json,sys; json.load(open(sys.argv[1]))" "${A}/usr/share/kuro/oh-my-posh.json"

# --- 4c. Oh My Posh binary (verified: must be a real, runnable ELF) ---
echo "[kuro] Downloading oh-my-posh..."
curl -fsSL --retry 3 \
    "https://github.com/JanDeDobbeleer/oh-my-posh/releases/latest/download/posh-linux-amd64" \
    -o "${A}/usr/local/bin/oh-my-posh"
chmod 0755 "${A}/usr/local/bin/oh-my-posh"
if ! head -c4 "${A}/usr/local/bin/oh-my-posh" | grep -q 'ELF'; then
    echo "ERROR: downloaded oh-my-posh is not an ELF binary (blocked download / rate limit?)." >&2
    exit 1
fi
"${A}/usr/local/bin/oh-my-posh" version >/dev/null

# --- 4d. fastfetch: 黒 logo (LazyVim-style ANSI-shadow blocks, white -> gray) ---
cat > "${A}/usr/share/kuro/logo.txt" <<'KURO_LOGO'
    $1██████████████████████████$7╗
    $1██$7══════════$1██$7══════════$1██$7║
    $1██$7║         $1██$7║         $1██$7║
    $2██████████████████████████$7║
    $2██$7══════════$2██$7══════════$2██$7║
    $2██$7║         $2██$7║         $2██$7║
    $3██████████████████████████$7║
    $7╚═══════════$3██$7════════════╝
$3██████████████████████████████████$7╗
$7╚═════$4██$7════════$4██$7════════$4██$7══════╝
      $4██$7║       $4██$7║       $4██$7║
      $4██████████████████████$7║
      $7╚═════════════════════╝
  $5██$7╗     $5██$7╗       $5██$7╗     $5██$7╗
  $5██$7║     $5██$7║       $5██$7║     $5██$7║
  $7╚═╝     ╚═╝       ╚═╝     ╚═╝
KURO_LOGO

cat > "${A}/etc/skel/.config/fastfetch/config.jsonc" <<'FF'
{
  "$schema": "https://github.com/fastfetch-cli/fastfetch/raw/dev/doc/json_schema.json",
  "logo": {
    "type": "file",
    "source": "/usr/share/kuro/logo.txt",
    "color": {
      "1": "38;2;255;255;255",
      "2": "38;2;232;232;232",
      "3": "38;2;208;208;208",
      "4": "38;2;184;184;184",
      "5": "38;2;160;160;160",
      "6": "38;2;136;136;136",
      "7": "38;2;68;68;68"
    },
    "padding": { "top": 1, "left": 2, "right": 4 }
  },
  "display": {
    "separator": " \u2192 ",
    "color": { "keys": "38;2;208;208;208", "title": "38;2;255;255;255" }
  },
  "modules": [
    "title", "separator", "os", "host", "kernel", "uptime",
    "shell", "terminal", "cpu", "memory"
  ]
}
FF
cp "${A}/etc/skel/.config/fastfetch/config.jsonc" "${A}/root/.config/fastfetch/config.jsonc"

# --- 4e. Fish config (static, no longer depends on the hook) ---
# FIX: guard oh-my-posh so a missing binary can never spam errors at login.
cat > "${A}/etc/fish/config.fish" <<'FISH'
if status is-interactive
    set -g fish_greeting
    fish_add_path -g ~/.local/bin

    type -q fastfetch; and fastfetch

    echo
    echo "Welcome, "(whoami)". Time now: "(date +%H:%M:%S)
    echo "Type kuro-install (or archinstall) to install Kuro to disk."
    echo

    if test -x /usr/local/bin/oh-my-posh
        oh-my-posh init fish --config /usr/share/kuro/oh-my-posh.json | source
    end
end
FISH

# --- 4f. Fonts, kmscon ---
cat > "${A}/etc/fonts/conf.d/99-kuro-nerd.conf" <<'FONTCONF'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <alias>
    <family>monospace</family>
    <prefer>
      <family>JetBrainsMono Nerd Font Mono</family>
      <family>DejaVu Sans Mono</family>
      <family>Symbols Nerd Font Mono</family>
    </prefer>
  </alias>
</fontconfig>
FONTCONF

cat > "${A}/etc/kmscon/kmscon.conf" <<'KMSCONCONF'
font-engine=pango
font-size=16
font-name=JetBrainsMono Nerd Font Mono, DejaVu Sans Mono
KMSCONCONF

# --- 4g. pacman mirrorlist + keyring service ---
cat > "${A}/etc/pacman.d/mirrorlist" <<'MIRRORLIST'
##
## Arch Linux repository mirrorlist
## Generated by Kuro build
##
Server = https://geo.mirror.pkgbuild.com/$repo/os/$arch
Server = https://mirror.rackspace.com/archlinux/$repo/os/$arch
Server = https://mirrors.kernel.org/archlinux/$repo/os/$arch
MIRRORLIST

# FIX: haveged removed (not needed on modern kernels, and one less package that
# can disappear from the repos and break the build).
cat > "${A}/etc/systemd/system/pacman-init.service" <<'PACMANINIT'
[Unit]
Description=Initializes Pacman keyring
After=time-sync.target
Before=archlinux-keyring-wkd-sync.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/pacman-key --init
ExecStart=/usr/bin/pacman-key --populate archlinux

[Install]
WantedBy=multi-user.target
PACMANINIT

echo '%wheel ALL=(ALL:ALL) NOPASSWD: ALL' > "${A}/etc/sudoers.d/10-wheel"

# --- 4h. Static systemd symlinks (masks + enables) ---
S="${A}/etc/systemd/system"
mkdir -p "${S}/multi-user.target.wants" "${S}/getty.target.wants"
# Units that break archiso boot on systemd 262
for unit in \
    systemd-nsresourced.service systemd-nsresourced.socket \
    systemd-homed.service systemd-homed-activate.service \
    systemd-userdbd.service systemd-userdbd.socket \
    systemd-tmpfiles-setup-dev-early.service
do
    ln -sf /dev/null "${S}/${unit}"
done
# kmscon replaces getty on tty1 (kmsconvt@ Conflicts= getty@, so mask getty@tty1)
ln -sf /dev/null "${S}/getty@tty1.service"
ln -sf /usr/lib/systemd/system/kmsconvt@.service "${S}/autovt@.service"
ln -sf /usr/lib/systemd/system/kmsconvt@.service "${S}/getty.target.wants/kmsconvt@tty1.service"
# Pacman / network
ln -sf /etc/systemd/system/pacman-init.service      "${S}/multi-user.target.wants/pacman-init.service"
ln -sf /usr/lib/systemd/system/reflector.service    "${S}/multi-user.target.wants/reflector.service"
ln -sf /usr/lib/systemd/system/NetworkManager.service "${S}/multi-user.target.wants/NetworkManager.service"

# --- 4i. kuro-install: archinstall + apply the Kuro look to the new system ---
cat > "${A}/usr/local/bin/kuro-install" <<'KINSTALL'
#!/usr/bin/env bash
# kuro-install - run archinstall, then (optionally) apply Kuro branding.
set -uo pipefail
[ "${EUID}" -eq 0 ] || exec sudo "$0" "$@"

echo "== Kuro installer (archinstall) =="
if ! ping -c1 -W3 archlinux.org >/dev/null 2>&1; then
    echo "No network. Connect first:  nmtui   (or: nmcli device wifi connect SSID password PASS)"
    read -rp "Continue anyway? [y/N] " a
    [[ "${a,,}" == y* ]] || exit 1
fi

archinstall "$@" || { echo "archinstall exited with an error; skipping Kuro branding."; exit 1; }

T=/mnt/archinstall
[ -d "${T}/etc" ] || { echo "Target ${T} is not mounted; nothing more to do."; exit 0; }

read -rp "Apply Kuro branding (fish, oh-my-posh, fastfetch 黒 logo) to the new system? [Y/n] " a
[[ "${a,,}" == n* ]] && exit 0

echo "[kuro] Installing fish + fastfetch in the target..."
arch-chroot "${T}" pacman -S --needed --noconfirm fish fastfetch ttf-jetbrains-mono-nerd \
    || echo "[kuro] WARNING: package install failed; branding files are still copied."

install -Dm755 /usr/local/bin/oh-my-posh "${T}/usr/local/bin/oh-my-posh"
install -Dm644 /usr/share/kuro/oh-my-posh.json "${T}/usr/share/kuro/oh-my-posh.json"
install -Dm644 /usr/share/kuro/logo.txt        "${T}/usr/share/kuro/logo.txt"
install -Dm644 /etc/fish/config.fish           "${T}/etc/fish/config.fish"
install -Dm644 /etc/skel/.config/fastfetch/config.jsonc "${T}/etc/skel/.config/fastfetch/config.jsonc"
install -Dm644 /etc/skel/.config/fastfetch/config.jsonc "${T}/root/.config/fastfetch/config.jsonc"
install -Dm755 /usr/local/bin/intaanetto "${T}/usr/local/bin/intaanetto"
for h in "${T}"/home/*; do
    [ -d "${h}" ] || continue
    u="$(basename "${h}")"
    install -Dm644 /etc/skel/.config/fastfetch/config.jsonc "${h}/.config/fastfetch/config.jsonc"
    arch-chroot "${T}" chown -R "${u}:${u}" "/home/${u}/.config" 2>/dev/null || true
done
sed -e 's/^ANSI_COLOR=.*/ANSI_COLOR="1;37"/' /etc/os-release > "${T}/etc/os-release.kuro" \
    && mv "${T}/etc/os-release.kuro" "${T}/etc/os-release"

echo "[kuro] Done. To use fish: chsh -s /usr/bin/fish <user>   (inside the installed system)"
echo "You can now reboot."
KINSTALL

# ---------- 5. GRUB custom theme (Nord dark "NIGHTFALL") ----------
THEME_DIR="${PROFILE_DIR}/grub/themes/kuro"
mkdir -p "${THEME_DIR}"

# Fonts -> GRUB .pf2 (restricted to the glyph ranges we need; a full Nerd Font
# would produce a multi-MB file and slow boot)
FONT_TTF=$(find /usr/share/fonts -name 'IosevkaNerdFontPropo-Regular.ttf' 2>/dev/null | head -n1 || true)
FONT_FAMILY="Iosevka Nerd Font Propo"
if [ -z "${FONT_TTF}" ]; then
    echo "[kuro] WARNING: Iosevka Nerd Font Propo not found, falling back to DejaVu Sans Mono"
    FONT_TTF=$(find /usr/share/fonts -name 'DejaVuSansMono.ttf' | head -n1)
    FONT_FAMILY="DejaVu Sans Mono"
fi
for sz in 14 20 24; do
    grub-mkfont -n "${FONT_FAMILY}" -s "${sz}" \
        -r 0x20-0x7e,0xb7-0xb7,0x2190-0x2193,0x2500-0x259f \
        -o "${THEME_DIR}/kuro-${sz}.pf2" "${FONT_TTF}"
done

# theme.txt is generated so that font names match the .pf2 files EXACTLY
# (GRUB matches "<family> <style> <size>" literally; a mismatch silently falls
# back to a default font) and so header rows are spaced by the real font height.
python3 - "${THEME_DIR}" <<'PYTHEME'
import os, struct, sys
d = sys.argv[1]

def pf2(path):
    b = open(path, "rb").read()
    pos, info = 0, {}
    while pos + 8 <= len(b):
        tag = b[pos:pos+4].decode("latin1")
        ln = struct.unpack(">I", b[pos+4:pos+8])[0]
        if tag == "DATA":
            break
        info[tag] = b[pos+8:pos+8+ln]
        pos += 8 + ln
    name = info["NAME"].rstrip(b"\0").decode()
    asc = struct.unpack(">H", info["ASCE"])[0]
    dsc = struct.unpack(">H", info["DESC"])[0]
    return name, asc + dsc

n14, _   = pf2(os.path.join(d, "kuro-14.pf2"))
n20, _   = pf2(os.path.join(d, "kuro-20.pf2"))
n24, pitch = pf2(os.path.join(d, "kuro-24.pf2"))

HEADER = [
    "███╗   ██╗██╗ ██████╗ ██╗  ██╗████████╗███████╗ █████╗ ██╗     ██╗     ",
    "████╗  ██║██║██╔════╝ ██║  ██║╚══██╔══╝██╔════╝██╔══██╗██║     ██║     ",
    "██╔██╗ ██║██║██║  ███╗███████║   ██║   █████╗  ███████║██║     ██║     ",
    "██║╚██╗██║██║██║   ██║██╔══██║   ██║   ██╔══╝  ██╔══██║██║     ██║     ",
    "██║ ╚████║██║╚██████╔╝██║  ██║   ██║   ██║     ██║  ██║███████╗███████╗",
    "╚═╝  ╚═══╝╚═╝ ╚═════╝ ╚═╝  ╚═╝   ╚═╝   ╚═╝     ╚═╝  ╚═╝╚══════╝╚══════╝",
]

t = []
t.append("# GRUB2 Theme: Text-Based Nord Dark/Midnight (Kuro live ISO)")
t.append('title-text: ""')
t.append('desktop-color: "#121212"')
t.append('terminal-font: "%s"' % n14)
t.append("")
for i, line in enumerate(HEADER):
    # full-width, centered label; rows are spaced by the real font height so
    # the box-drawing glyphs join up vertically at any resolution
    t.append("+ label {")
    t.append("    top = 12%%+%d" % (i * pitch))
    t.append("    left = 0")
    t.append("    width = 100%")
    t.append('    text = "%s"' % line)
    t.append('    font = "%s"' % n24)
    t.append('    color = "#5e81ac"')
    t.append('    align = "center"')
    t.append("}")
t.append("""
+ boot_menu {
    left = 30%
    top = 42%
    width = 40%
    height = 30%
    item_font = "@@F20@@"
    item_color = "#D8DEE9"
    item_height = 40
    item_padding = 10
    item_spacing = 5
    item_align = "center"
    selected_item_color = "#A3BE8C"
    selected_item_bg_color = "#3B4252"
    scrollbar = false
}

+ label {
    id = "__info_label__"
    text = "[↑/↓] select    [Enter] boot    [e] edit    [c] command line"
    font = "@@F14@@"
    color = "#4c566a"
    align = "center"
    left = 10%
    top = 90%
    width = 80%
}
""".replace("@@F20@@", n20).replace("@@F14@@", n14))
open(os.path.join(d, "theme.txt"), "w", encoding="utf-8").write("\n".join(t) + "\n")
print("[kuro] grub theme fonts:", n14, "|", n20, "|", n24, "| row pitch", pitch)
PYTHEME

# Hook the theme into the ISO's grub.cfg. FIX: the old code used ($root), which
# is not yet the ISO at the top of grub.cfg, so the theme never loaded. Use
# ${prefix} (same thing archiso uses for unicode.pf2) and insert the block
# right before the first menuentry.
GRUB_CFG="${PROFILE_DIR}/grub/grub.cfg"
if [ -f "${GRUB_CFG}" ]; then
    sed -i 's/Arch Linux/Kuro/g' "${GRUB_CFG}"
    python3 - "${GRUB_CFG}" <<'PYCFG'
import sys
p = sys.argv[1]
s = open(p, encoding="utf-8").read()
block = '''
# --- Kuro NIGHTFALL theme ---
insmod font
insmod all_video
insmod gfxterm
insmod gfxmenu
insmod png
set gfxmode=auto
set gfxpayload=keep
loadfont "${prefix}/themes/kuro/kuro-14.pf2"
loadfont "${prefix}/themes/kuro/kuro-20.pf2"
loadfont "${prefix}/themes/kuro/kuro-24.pf2"
terminal_output gfxterm
set theme="${prefix}/themes/kuro/theme.txt"
export theme
# --- end theme ---

'''
i = s.find("\nmenuentry")
s = (s[:i+1] + block + s[i+1:]) if i != -1 else (s + block)
open(p, "w", encoding="utf-8").write(s)
PYCFG
fi

[ -f "${PROFILE_DIR}/grub/loopback.cfg" ] && sed -i 's/Arch Linux/Kuro/g' "${PROFILE_DIR}/grub/loopback.cfg"
find "${PROFILE_DIR}/syslinux" "${PROFILE_DIR}/efiboot" -type f \( -name '*.cfg' -o -name '*.conf' \) \
    -exec sed -i 's/Arch Linux/Kuro/g' {} + 2>/dev/null || true

# ---------- 6. Build-time customization (users + branding only) ----------
cat > "${A}/root/customize_airootfs.sh" <<'HOOK'
#!/usr/bin/env bash
set -euo pipefail

echo "[kuro] customize_airootfs running"

# Belt and braces: modes are also declared in profiledef.sh file_permissions
chmod 0755 /usr/local/bin/oh-my-posh /usr/local/bin/intaanetto /usr/local/bin/kuro-install

# ---- Branding ----
echo "Kuro" > /etc/hostname

cat > /etc/os-release <<'EOF'
NAME="Kuro"
PRETTY_NAME="Kuro"
ID=kuro
ID_LIKE=arch
BUILD_ID=rolling
ANSI_COLOR="1;37"
HOME_URL="https://github.com/Vinzcoder/Intanneto"
DOCUMENTATION_URL="https://wiki.archlinux.org/"
SUPPORT_URL="https://bbs.archlinux.org/"
BUG_REPORT_URL="https://gitlab.archlinux.org/groups/archlinux/-/issues"
PRIVACY_POLICY_URL="https://terms.archlinux.org/docs/privacy-policy/"
EOF

cat > /etc/lsb-release <<'EOF'
LSB_VERSION="rolling"
DISTRIB_ID=Kuro
DISTRIB_RELEASE=rolling
DISTRIB_CODENAME=rolling
DISTRIB_DESCRIPTION="Kuro"
EOF

echo "Welcome to Kuro!" > /etc/issue
: > /etc/motd
rm -f /etc/motd.d/* /etc/issue.d/* 2>/dev/null || true
grep -q " Kuro" /etc/hosts 2>/dev/null || echo "127.0.1.1 Kuro" >> /etc/hosts

# ---- Users ----
if ! id -u arch >/dev/null 2>&1; then
    useradd -m -G wheel -s /usr/bin/fish arch   # copies /etc/skel (fastfetch config)
    passwd -d arch
fi
usermod -s /usr/bin/fish root
usermod -s /usr/bin/fish arch

# ---- Intaanetto per-user setup ----
for u in root arch; do
    if [ "$u" = "arch" ]; then home=/home/arch; else home=/root; fi
    mkdir -p "$home/.intaanetto/firefox" "$home/.local/bin"
    cp /usr/share/kuro/homeconfig.json "$home/.intaanetto/homeconfig.json"
    cp /usr/share/kuro/homeconfig.json "$home/.intaanetto/config.json"
    [ -f "$home/.intaanetto/data.json" ] || printf '{"hist":[],"marks":[]}\n' > "$home/.intaanetto/data.json"
    cp /usr/local/bin/intaanetto "$home/.local/bin/intaanetto"
    chmod 0755 "$home/.local/bin/intaanetto"
done
mkdir -p /home/arch/Intanneto
cp /usr/local/bin/intaanetto /home/arch/Intanneto/intaanetto.js
cp /usr/share/kuro/homeconfig.json /home/arch/Intanneto/homeconfig.json

# NOTE: no `pacman-key --init` at build time (a baked keyring is shared by every
# copy of the ISO); pacman-init.service creates it on first boot instead.

fc-cache -f || true
chown -R arch:arch /home/arch

echo "[kuro] customize_airootfs done"
HOOK
chmod +x "${A}/root/customize_airootfs.sh"

# ---------- 7. Build ISO ----------
mkarchiso -v -r -w "${WORKDIR}/work" -o "${OUT_DIR}" "${PROFILE_DIR}"

# ---------- 8. Locate, size-check, and zip ----------
ISO_FILE=$(find "${OUT_DIR}" -maxdepth 1 -name "${ISO_NAME}-*.iso" | head -n1)
if [ -z "${ISO_FILE}" ]; then
    echo "ERROR: ISO not found in ${OUT_DIR}" >&2
    exit 1
fi

SIZE_MB=$(du -m "${ISO_FILE}" | cut -f1)
echo "ISO built: ${ISO_FILE} (${SIZE_MB} MB)"

if [ "${SIZE_MB}" -gt 1200 ]; then
    echo "WARNING: ISO is ${SIZE_MB} MB, over the 1.2 GB target."
fi

ZIP_FILE="${OUT_DIR}/kuro-iso.zip"
(cd "${OUT_DIR}" && zip -9 "${ZIP_FILE}" "$(basename "${ISO_FILE}")")
echo "ZIP created: ${ZIP_FILE}"
if [ -n "${SUDO_USER:-}" ]; then chown -R "${SUDO_USER}:" "${WORKDIR}/out" 2>/dev/null || true; fi
