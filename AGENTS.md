# PoliTost Pyxis

Electron desktop study app. Use Node.js 26 and npm. Core owns persistence and jobs; renderer calls the validated contract in `src/shared`. Follow `CONTRIBUTING.md` and `docs/architecture.md`.

`map/index.html` draws the app's internals as cards, lines and replays. When a change adds, removes or rewires a process, worker, store, AI tool or outside service it shows, update its `MAP` block and its `asOf` date in the same pull request. Leave the engine outside that block alone.

## Checks

- `npm ci` installs Electron and builds native dependencies for its ABI.
- `npm run test:fixtures && npm run build` prepares pinned Python, drawing, OCR and embedding fixtures and the workers.
- `npm run typecheck` checks core, renderer and the e2e specs.
- `PYXIS_TEST_E5=.tmp/e5 npm test -- --maxWorkers=2` runs unit checks under Electron's Node. Narrow the file list while developing.
- `PYXIS_E2E_HIDDEN=1 npx playwright test --workers=1` runs native checks without showing windows. Linux needs `xvfb-run -a` before `npx`.

Do not rebuild native dependencies for ordinary Node. Do not enable live-provider tests or copy user workspaces, credentials or crash dumps into reports. Use fixture material. Report explicit skips and platform limits. Preserve both English and Italian copy and both themes when changing UI.

## Cursor Cloud

`.cursor/environment.json` builds a Debian environment with Node 26, native build tools, GitHub CLI and Xvfb. Installation prepares dependencies, fixtures and workers. No application starts automatically. For Linux native checks run `xvfb-run -a npx playwright test --workers=1`; keep Electron's sandbox enabled. If the host denies namespace sandboxing, inspect the scoped AppArmor setup in `.github/actions/prepare` rather than adding `--no-sandbox`.

Create a feature branch and a pull request against `next`, where the next minor version is built. Only urgent fixes to the current release go against `main`. Include the resulting behavior and validation evidence. Use GitHub checks to diagnose CI failures, fix the cause and rerun affected checks. Pull requests run the Linux checks; the four-platform build and packaged-app checks in `full.yml` run by hand, on packaging and dependency changes, and before every release. Resolve review comments before merging; do not merge failing checks or publish a release as part of an ordinary development task. Cursor account access, repository permissions, Bugbot and automations are configured in Cursor's dashboard, not by committing secrets here.
