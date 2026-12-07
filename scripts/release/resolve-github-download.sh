#!/usr/bin/env bash
# Resolve a published release's verified download and checksum for the site build.
set -euo pipefail

: "${GITHUB_REPOSITORY:?Set the GitHub repository}"
: "${GITHUB_ENV:?Set the path to the GitHub Actions environment file}"
: "${RELEASE_TAG:?Set the published release tag}"

if [[ ! "$RELEASE_TAG" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]]; then
  printf '%s\n' 'Use a tag such as v0.1.0-alpha.1.' >&2
  exit 1
fi

archive="Idra-Code-${RELEASE_TAG}-macos-arm64.zip"
base_url="https://github.com/${GITHUB_REPOSITORY}/releases/download/${RELEASE_TAG}"
checksum_url="$base_url/SHA256SUMS.txt"
release="$(curl --fail --silent --show-error --retry 3 --max-time 30 \
  "https://api.github.com/repos/${GITHUB_REPOSITORY}/releases/tags/${RELEASE_TAG}")"
asset_digest="$(jq -er --arg tag "$RELEASE_TAG" --arg archive "$archive" '
  select(.tag_name == $tag and .draft == false and .published_at != null)
  | .assets[]
  | select(.name == $archive and .state == "uploaded")
  | .digest | select(test("^sha256:[0-9a-f]{64}$"))
' <<< "$release")"
checksum="$(curl --fail --silent --show-error --retry 3 --max-time 30 --location "$checksum_url")"
if [[ "$checksum" != "${asset_digest#sha256:}  $archive" ]]; then
  printf '%s\n' 'The public checksum does not match the GitHub release asset digest.' >&2
  exit 1
fi

download_url="$base_url/$archive"
curl --fail --silent --show-error --retry 3 --max-time 30 --location --head --output /dev/null "$download_url"
printf 'IDRA_DOWNLOAD_URL=%s\nIDRA_SHA256_URL=%s\n' "$download_url" "$checksum_url" >> "$GITHUB_ENV"
