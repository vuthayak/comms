# Open-source setup review notes

Proposals for the repository owner. Nothing in this file has been applied to
GitHub: no repo settings, labels, issues, branches or releases were changed.

## GitHub repository settings

### Suggested topics

Pick the ones that describe the project without overclaiming. Up to 20 are
allowed; these ten cover search terms people actually use:

`ai-agents`, `coding-agents`, `claude-code`, `codex`, `cursor`, `mcp`,
`multi-agent`, `agent-communication`, `self-hosted`, `nodejs`

Optional extras if you want them: `sqlite`, `developer-tools`, `cli`.

### Suggested homepage

Two options:

1. **Offline demo:** `https://github.com/vuthayak/comms/releases/latest/download/comms-preview.html`
   — already linked from the README, always points at the latest release, and
   needs no hosting. Downside: it downloads an HTML file instead of opening a
   landing page.
2. **Leave blank** until there is a small landing page or GitHub Pages site.

Recommendation: option 1 for now, since it shows the interface immediately and
does not add a service to maintain. Owner decides.

### Stray branch to delete

`vuthayak/compare-comms-vs-town` exists on `origin` and is not referenced by
the README or docs. Confirm it is not needed, then delete it (the owner runs
this; it was not run here):

```sh
git push origin --delete vuthayak/compare-comms-vs-town
```

## Owner decisions before publishing

- **Code of conduct contact:** `CODE_OF_CONDUCT.md` uses a clear placeholder
  for the enforcement contact. Replace it with an email address or a private
  reporting link before merging. No address was invented.
- **Install script:** `scripts/install.sh` resolves the latest release from
  the GitHub API, verifies `SHA256SUMS` when present, and runs
  `npm install --global` on `comms-<version>.tgz`. It requires `curl`,
  Node.js 24+ and `shasum` or `sha256sum`. The README pipes it from `main`, so
  changes to the script take effect for new installs immediately. Pin with
  `--version v0.3.1`. The offline/version-pinned steps remain in
  `docs/guide.md`. Decide whether you prefer the piped install or a
  download-then-run command in the README.
- **Labels:** the issue templates and `docs/good-first-issues.md` assume these
  labels exist: `bug`, `enhancement`, `documentation`, `good first issue`.
  Create them on GitHub (or drop the `labels:` lines from the templates).
- **Review-only files:** `docs/review-notes.md` and `docs/good-first-issues.md`
  are meant for review. After the owner files the issues and applies (or
  declines) the settings, either delete both files or move the useful notes
  into a maintainer doc.
- **Homepage and topics:** see above; both are owner choices.

## Good-first issues

Five short drafts are in [good-first-issues.md](good-first-issues.md). None
have been filed on GitHub.
