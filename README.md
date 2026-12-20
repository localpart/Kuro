<div align="center">

# 黒 Kuro

**A minimal, monochrome, CLI-only Linux live ISO built on Arch.**
No desktop. No noise. Just a black terminal, a calm browser, and the tools you need.

![Arch based](https://img.shields.io/badge/base-Arch%20Linux-1793d1?style=flat-square)
![Interface](https://img.shields.io/badge/interface-CLI%20only-000000?style=flat-square)
![Theme](https://img.shields.io/badge/theme-black%20%2F%20gray%20%2F%20white-888888?style=flat-square)

</div>

---

## Screenshots

<p align="center">
  <img src="Assets/Images/Screenshot_20261220_105201.png" width="48%" alt="Kuro login screen">
  <img src="Assets/Images/Screenshot_20261220_105300.png" width="48%" alt="fastfetch with the 黒 logo and the Oh My Posh prompt">
</p>
<p align="center">
  <img src="Assets/Images/Screenshot_20261220_105315.png" width="48%" alt="Intaanetto terminal browser">
  <img src="Assets/Images/Screenshot_20261220_105338.png" width="48%" alt="yazi file manager">
</p>

| Screenshot | What it shows |
|---|---|
| Top left | The login screen on the kmscon console |
| Top right | fastfetch with the 黒 block logo, plus the Oh My Posh prompt |
| Bottom left | **Intaanetto**, the built-in terminal web browser |
| Bottom right | **yazi**, the terminal file manager |

## Features

- **Arch-based live ISO** built with [archiso](https://wiki.archlinux.org/title/Archiso)
- **fish** shell with **Oh My Posh** (black / gray / white theme)
- **fastfetch** with a custom 黒 logo in LazyVim-style block art
- **kmscon** console with Nerd Font support, so prompt icons render properly
- **Intaanetto**, a terminal browser powered by Firefox (WebDriver BiDi) with built-in adblock
- **yazi**, **cmatrix**, **htop**, **vim / nano**, **git**, **Node.js**
- **NetworkManager** (`nmtui`), working `pacman` (mirrorlist, keyring, reflector)
- **archinstall** plus a `kuro-install` helper that installs Kuro and applies the look to the new system
- Custom Nord-dark **GRUB theme** for UEFI boot

## Download

Grab the latest ISO from the **[Releases](../../releases)** page.

Verify it before use:

```bash
sha256sum -c kuro.iso.sha256
```

## Try it

### In QEMU (recommended for a first look)

```bash
qemu-system-x86_64 -enable-kvm -m 3G -cdrom kuro-*.iso -boot d
```

For UEFI (this shows the GRUB menu), add OVMF firmware:

```bash
qemu-system-x86_64 -enable-kvm -m 3G -cdrom kuro-*.iso -boot d \
  -drive if=pflash,format=raw,readonly=on,file=/usr/share/edk2/x64/OVMF_CODE.4m.fd
```

### On real hardware

```bash
sudo dd if=kuro-*.iso of=/dev/sdX bs=4M status=progress oflag=sync
```

Replace `/dev/sdX` with your USB drive. **Double-check it, because `dd` erases the drive.**

## Usage

Log in as `root` (no password) or `arch` (no password, sudo enabled).

| Command | What it does |
|---|---|
| `intaanetto` | Open the terminal browser |
| `yazi` | File manager |
| `nmtui` | Connect to Wi-Fi / network |
| `kuro-install` | Install Kuro to disk (runs `archinstall`) |
| `archinstall` | Stock Arch installer |
| `fastfetch` | System info with the 黒 logo |
| `cmatrix` | Because you can |

## Build it yourself

You need an Arch Linux machine (or VM), root access, and about 8 GB of free disk space.

```bash
git clone https://github.com/localpart/Kuro.git
cd Kuro
chmod +x build-kuro.sh
sudo ./build-kuro.sh
```

The script needs `intaanetto.js` in the same folder. The finished ISO lands in `~/kuro-build/out/`.

## Repository layout

```
Kuro/
├── build-kuro.sh      # builds the whole ISO
├── Assets/Images/     # screenshots used in this README
└── README.md
```

## Credits

[Arch Linux](https://archlinux.org) · [archiso](https://gitlab.archlinux.org/archlinux/archiso) · [Oh My Posh](https://ohmyposh.dev) · [fastfetch](https://github.com/fastfetch-cli/fastfetch) · [kmscon](https://github.com/Aetf/kmscon) · [yazi](https://github.com/sxyazi/yazi) · [Firefox](https://www.mozilla.org/firefox/)

Kuro is an independent project and is not affiliated with or endorsed by Arch Linux.
