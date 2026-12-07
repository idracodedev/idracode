# Releasing Idra Code

[GitHub](https://github.com/idracodedev/idracode) hosts the source, release notes, and binaries. One workflow builds the Apple silicon ZIP and opens a draft prerelease. A separate workflow deploys the static site to Cloudflare Workers. GitHub allows up to 2 GiB per release asset, which covers the current preview ZIP. [GitHub Releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)

## First push

Review the files and commit metadata that will be made public. Keep personal contact details, scratch files, private backups, and generated binaries out of the first push. Include the MIT license and preserve Code-OSS and bundled dependency notices. Push the reviewed default branch explicitly to [idracodedev/idracode](https://github.com/idracodedev/idracode). Verify that a signed-out visitor can clone the public repo. GitHub discovers the manually triggered workflows from the default branch.

## Build and publish a macOS preview

1. Tag a reviewed commit from the default branch, for example `v0.1.0-alpha.1`, and push that tag explicitly. In GitHub Actions, run **Prepare macOS preview** from the default branch and enter the tag.
2. The Apple silicon runner checks out the tag, installs the Node version from the pinned Code-OSS revision, tests the Pi host, and packages the app. It verifies the ZIP structure and generates `SHA256SUMS.txt`. A separate job creates a draft GitHub prerelease with the ZIP and checksum. [GitHub runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) · [Draft releases](https://cli.github.com/manual/gh_release_create)
3. Download and test the candidate. Verify launch, a Pi turn, and change review. The current packager ad-hoc signs the app. For the public macOS download, finish the app rename and choose a Developer ID signing identity before signing and notarizing the build. If you replace the draft asset after signing, regenerate and replace its checksum from the final ZIP. Review the notes and publish the draft once the install and downloads are verified. [Apple notarization guide](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
4. If upload fails after the draft is created, open the draft and compare its assets to the workflow artifact. Attach any missing file from that run. Use a new tag for a different build once a release has been published.

### Rehearse locally

On Apple silicon, check out an existing release tag in a fresh clone. Install Git, Xcode command line tools, Corepack, pnpm, Python 3.11 or later, and the Node version specified by the pinned Code-OSS revision.

```sh
bash scripts/release/build-macos-arm64.sh v0.1.0-alpha.1
(cd dist/releases/v0.1.0-alpha.1 && shasum -a 256 -c SHA256SUMS.txt)
```

You can also stage an existing ZIP with `python3 scripts/release/stage-macos.py v0.0.0-rehearsal.1`. The rehearsal checks package contents and the checksum. It cannot establish that an older ZIP was built from the current revision.

## Deploy the website

Configure a GitHub **production** environment with the `CLOUDFLARE_API_TOKEN` secret and the `CLOUDFLARE_ACCOUNT_ID` variable. Bootstrap the `idra-marketing` Worker if needed and attach `idra.sh` through Cloudflare. Use a token scoped to deploying this Worker. Keep domain configuration in Cloudflare so the deploy token needs no permissions to edit routes. [Cloudflare deployment permissions](https://developers.cloudflare.com/workers/authorization/) · [Custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

Run **Deploy marketing website** from the default branch of the public repo:

- Leave the release tag blank for a source-only site with **Build from source** as the primary action.
- Supply a published tag to show **Download for Mac**. The workflow compares the public checksum with GitHub’s ZIP digest and checks the download can be reached without credentials before deploying. For later site-only updates, supply the currently advertised release tag to keep its download link active. [GitHub release asset fields](https://docs.github.com/en/rest/releases/assets)

The Astro build contains the site, and GitHub serves the large ZIP. Test the live homepage, the source link, the download and checksum, and the `idracode.com` redirect. The [website README](../website/README.md) has the domain routing steps.
