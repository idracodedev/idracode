const sourceUrl = 'https://github.com/idracodedev/idracode';
const guide = `${sourceUrl}/blob/main/docs/guide`;

export const project = {
  sourceUrl,
  cloneUrl: `${sourceUrl}.git`,
  sourcePublished: process.env.IDRA_SOURCE_PUBLISHED === 'true',
  releasesUrl: `${sourceUrl}/releases`,
  issuesUrl: `${sourceUrl}/issues`,
  docs: {
    home: `${guide}/README.md`,
    install: `${guide}/install.md`,
    gettingStarted: `${guide}/getting-started.md`,
    reviewing: `${guide}/reviewing-changes.md`,
    worktrees: `${guide}/worktrees.md`,
    permissions: `${guide}/permissions-and-spending.md`,
    editor: `${guide}/editor-features.md`,
    troubleshooting: `${guide}/troubleshooting.md`,
  },
};
