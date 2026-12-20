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
