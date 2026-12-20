#!/usr/bin/env bash
# shellcheck disable=SC2034

iso_name="kuro"
iso_label="KURO"
iso_publisher="Kuro <https://github.com/Vinzcoder/Intanneto>"
iso_application="Kuro"
iso_version="$(date --date="@${SOURCE_DATE_EPOCH:-$(date +%s)}" +%Y.%m.%d)"
install_dir="arch"
bootmodes=('bios.syslinux' 'uefi.grub')
pacman_conf="pacman.conf"
airootfs_image_type="erofs"
airootfs_image_tool_options=('-zlzma,109' -E 'ztailpacking')
bootstrap_tarball_compression=(xz -9e)
file_permissions=(
  ["/etc/shadow"]="0:0:400"
)

file_permissions+=(
  ["/usr/local/bin/oh-my-posh"]="0:0:755"
  ["/usr/local/bin/intaanetto"]="0:0:755"
  ["/usr/local/bin/kuro-install"]="0:0:755"
  ["/root/customize_airootfs.sh"]="0:0:755"
  ["/etc/sudoers.d/10-wheel"]="0:0:440"
)
