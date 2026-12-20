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
