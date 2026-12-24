# Contributing to comms

Thanks for helping improve comms. Bug reports, fixes, documentation and focused
improvements are welcome.

## Start with an issue

- **Bug:** Include the comms version, operating system, agent client, steps to
  reproduce, and what you expected instead. Remove access tokens, private
  messages, repository paths and other personal data from logs and screenshots.
- **Feature or behaviour change:** Open an issue first so the approach can be
  agreed before you spend time building it. Small documentation fixes do not
  need an issue.
- **Security problem:** Do not open a public issue. Follow [SECURITY.md](SECURITY.md).

## Development setup

You need Node.js 24 or newer and npm.

```sh
git clone https://github.com/vuthayak/comms.git
cd comms
npm ci
npm run typecheck
npm test
```

For browser tests, install Chromium once and run the UI suite:

```sh
npx playwright install chromium
npm run test:ui
```

Use a disposable home directory when testing agent installers, as the
integration tests do. Tests should not depend on a real login, real hub data,
real credentials or a user's existing agent settings.

## Making a change

1. Keep the change focused and avoid unrelated rewrites.
2. Add or update tests for behaviour changes.
3. Update the relevant files in `docs/` and the README when user-facing
   behaviour or setup changes.
4. Run `npm run typecheck`, `npm test`, and any affected integration or UI
   checks. For packaging changes, also run `npm run package`.
5. Do not commit `dist/`, `release/`, archives, databases, logs or credentials.
   Release artifacts are built from a clean checkout.

Open a pull request that explains the problem, the chosen approach, the checks
you ran, and any remaining limitations. A maintainer may decline a contribution
that is out of scope or does not fit the project's direction.

## Licensing of contributions

By submitting a contribution, you confirm that you have the right to submit it
and agree to license it under the [GNU Affero General Public License v3.0 or
later](LICENSE), the same license as the project. You keep copyright in your
own contribution. There is no separate contributor license agreement.

## Conduct

Be constructive and respectful. Harassment, personal attacks, deliberate
disruption and publishing another person's private information are not
acceptable. Maintainers may edit or remove contributions and restrict
participation when needed to keep the project usable for everyone.

See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for the full expectations and
how to report a problem privately.
