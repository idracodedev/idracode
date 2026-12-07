# Idra Code marketing website

This static Astro project serves the homepage and developer-preview guide. The launch plan is in [docs/MARKETING.md](../docs/MARKETING.md).

## Local development

Run these commands from `website/` with Node 22.12 or later.

```sh
npm ci
npm run dev
npm run build
```

The build produces `dist/`. The project has its own npm lockfile so it can build independently of the editor’s pnpm workspace.

## Cloudflare deployment

Run **Deploy marketing website** on [GitHub](https://github.com/idracodedev/idracode/actions) from the default branch of the public repo. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the GitHub production environment as described in the [release guide](../docs/RELEASING.md). Supply a published release tag to include a verified installer or leave it blank for a source-only site.

For a local dry run, run `npm run build` then `npx wrangler deploy --dry-run` from `website/`. Wrangler serves `dist/` as static assets.

1. Inspect the Worker preview, then attach `idra.sh` under **Settings → Domains & Routes → Custom Domain**. The domain’s Cloudflare zone must be active.
2. Add proxied DNS records for the redirect hostnames where needed. In each relevant zone, add a Single Redirect rule for `idracode.com`, `www.idracode.com`, or `www.idra.sh`. Use the dynamic destination `concat("https://idra.sh", http.request.uri.path)` and enable **Preserve query string**. Start with a temporary redirect, then use a 301 after verification.
3. Check that `https://idracode.com/preview/?utm_source=check` redirects to `https://idra.sh/preview/?utm_source=check`. Check the two `www` hostnames and HTTP as well. Verify the canonical URL, sitemap, and custom 404 on idra.sh.

[Workers Builds Git providers](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/) · [Astro deployment](https://developers.cloudflare.com/workers/framework-guides/web-apps/astro/) · [Worker custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) · [Cloudflare redirect settings](https://developers.cloudflare.com/rules/url-forwarding/single-redirects/settings/)

## Source release

The preview guide reads the repository address from `src/project.ts`. The deployment workflow sets `IDRA_SOURCE_PUBLISHED=true` to enable clone instructions. The workflow adds download and checksum URLs only when a published release passes verification.

## Record the editor demo

Build the macOS editor first, as described in the [project README](../README.md), and install FFmpeg with the H.264 and WebP encoders. From the repository root, run `node website/scripts/record-demo.mjs` to replace the homepage video and poster.

The script uses Playwright, a temporary Git repository, and the same deterministic test provider as the smoke suite. It checks the file after undoing one hunk and again after keeping the other.

## Package and link the macOS download

Build the Pi host, sync the fork, and run `npm run gulp -- vscode-darwin-arm64` from the Code-OSS checkout with the Node version from `vscode/.nvmrc`. Then run `python3 website/scripts/package-macos-preview.py` from the project root. This adds the Pi runtime to the packaged app, preserves the upstream notices, adds the Idra license, and creates an ad-hoc-signed ZIP in `website/.downloads/`. Astro dev serves the ZIP directly when it exists.

Publish the tested archive as a GitHub release asset. Use the deployment workflow to resolve the public URL and checksum. The ZIP exceeds the Workers Static Assets per-file limit and stays on GitHub.

Before publishing the privacy notice, confirm who operates the site and what Cloudflare and the download host log, including retention. Update the notice if you add analytics or a signup form. [GDPR Article 13](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng) · [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
