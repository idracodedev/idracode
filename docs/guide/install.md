# Install Idra

Idra runs on Macs with Apple silicon (M1 or later). There is no Intel, Windows or Linux build yet.

## Download the preview

1. Download `Idra-Code-<version>-macos-arm64.zip` from the [latest release](https://github.com/idracodedev/idracode/releases) or from [idra.sh/download](https://idra.sh/download/).
2. Unzip it and drag **Idra Code** to Applications. If you are updating, replace the old copy. Your settings, keys and sessions are kept.
3. The preview is not notarized by Apple yet, so macOS blocks the first launch. Open Idra once, then go to **System Settings › Privacy & Security** and click **Open Anyway**.

### Check the download

Each release has a `SHA256SUMS.txt`. Put it in the same folder as the ZIP and run:

```sh
shasum -a 256 -c SHA256SUMS.txt
```

### Updates

Idra doesn't update itself yet. Watch the [releases page](https://github.com/idracodedev/idracode/releases) (GitHub: **Watch › Custom › Releases**) and install new versions the same way.

## Build from source

You need Git, Node 24 (the exact version is in `vscode/.nvmrc` after bootstrap), Corepack, and the Xcode command line tools.

```sh
git clone https://github.com/idracodedev/idracode.git idra-code
cd idra-code
corepack enable
pnpm fork:bootstrap
cd vscode
node build/next/index.ts transpile
node build/lib/electron.ts
./scripts/code.sh
```

Bootstrap clones the pinned Code-OSS revision, builds the Pi host, applies Idra's overlay and patches, and installs dependencies. It takes a while the first time.

The [project README](../../README.md) explains how the source is laid out and how to work on the fork.

## Next

[Your first agent](getting-started.md)
