import { statSync } from 'node:fs';
import { resolve } from 'node:path';

export const downloadFilename = 'Idra-Code-preview-macos-arm64.zip';
export const downloadPath = `/downloads/${downloadFilename}`;
export const localArchive = resolve('.downloads', downloadFilename);

export function getDownload() {
  const releaseUrl = process.env.IDRA_DOWNLOAD_URL;
  if (releaseUrl) {
    return { url: releaseUrl, size: null, local: false, checksumUrl: process.env.IDRA_SHA256_URL };
  }

  if (import.meta.env.DEV) {
    const file = statSync(localArchive, { throwIfNoEntry: false });
    if (file?.isFile()) {
      return { url: downloadPath, size: Math.ceil(file.size / 1024 ** 2), local: true, checksumUrl: undefined };
    }
  }

  return null;
}
