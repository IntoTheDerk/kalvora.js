# Contributing to kalvora.js

Thanks for your interest in contributing. This project is community-run — every contribution matters, whether it's a bug fix, a new module, documentation improvements, or a well-written issue.

## Getting Started

**Prerequisites:** Node.js 20.19 or later.

```bash
git clone https://github.com/intothederk/kalvora.js.git
cd kalvora.js
npm ci
```

The standard `prepare` lifecycle installs the separately locked protobuf build
dependencies and runs the SDK build, producing the ignored `dist/` exports and
generated protobuf bindings. It also runs when npm installs a Git dependency.
Use an exact reviewed commit, for example
`git+https://github.com/intothederk/kalvora.js.git#<full-commit-sha>`; no npm
publication is required. The SHA pins SDK source, not an immutable prebuilt
artifact. Dependency/code-generator installation needs network access or a
populated cache. Lifecycle scripts must be enabled, and the build currently
requires the optional Solana dependencies for its root exports and CJS bundle.
The hook builds and validates bundles; it does not publish or run live tests.

After source edits, run `npm run build` explicitly. To set up a checkout without
running the lifecycle immediately, use `npm ci --ignore-scripts`, then install
the protobuf dependencies and run the build yourself before importing the SDK.

Verify everything is working:

```bash
npm run validate   # type-check + lint (zero warnings) + tests
```

## Making Changes

1. **Create a branch from `main`.** Collaborators with write access push branches to this repository; everyone else forks it first. Use a descriptive name like `fix/nonce-retry-logic` or `feat/staking-rewards`. Nobody pushes to `main` directly.

2. **Write your code.** The codebase is TypeScript with strict mode enabled. Follow the patterns you see in existing modules — each module lives in its own directory under `src/` with its own types, tests, and examples.

3. **Add tests.** We use [Vitest](https://vitest.dev). Tests live alongside the code they cover (in a `tests/` directory within each module). Run your module's tests in isolation while developing:

   ```bash
   # Run tests for a specific module
   npx vitest run src/coin-txn
   npx vitest run src/query
   npm run test:watch            # everything, in watch mode
   ```

   Unit tests must stay offline: pass `nonce` + `feeAmountParts` to builders,
   and use ConnectRPC's `createRouterTransport` for RPC code (see
   `src/query/tests`). Read-only checks against a real node belong in
   `src/query/tests/live.test.ts`, gated on `KALVORA_LIVE_ENDPOINT`.

4. **Add examples** if you're introducing new functionality. Examples live in `examples/` directories within each module and should be runnable with `npx tsx`.

5. **Update documentation.** If your change affects a module's public API, update that module's README. Keep the root README focused on high-level concepts — detailed docs belong in module READMEs.

6. **Lint and type-check** before submitting:

   ```bash
   npm run lint:fix
   npm run validate
   ```

7. **Protocol changes** come from the official Kalvora protos (`txn.proto`,
   `validator.proto`, `kal_api.proto`), which are committed byte-identical
   (including each file's original line endings). Never hand-edit `proto/*.proto`.
   Point `KALVORA_PROTO_SOURCE` (or `--source`) at the release's flat
   `kal_validator/proto` directory. Run `npm run proto:sync`, then
   `npm run build:proto`, and use `npm run proto:check` to verify the copies. `guardian.proto` is
   not part of the official release and is only synced when the source has it.

## Pull Requests

Keep PRs focused. One feature or fix per PR is easier to review than a grab-bag of changes.

In your PR description, explain **what** changed and **why**. If there's a related issue, reference it. If the change affects the public API, call that out explicitly.

All PRs should pass linting, type-checking, and tests before requesting review. PR CI runs the tests on Node 20, 24 and 26. Each version runs three Vitest shards in parallel on one four-vCPU runner. A separate Node 24 job checks types, lints and builds the SDK.

Title the PR in [Conventional Commits](https://www.conventionalcommits.org/) style (`fix(query): ...`, `feat!: ...`). PRs are **squash-merged**, so the PR title and description become the single commit on `main`; your branch's individual commits don't need to be tidy, and the branch is deleted after merge. To catch up with `main`, merge or rebase your branch as you prefer, but never force-push `main`.

Don't add AI attribution: no `Co-Authored-By:` trailers naming an AI tool and no "Generated with ..." lines in commits or PR descriptions. CI rejects PRs that contain them.

## Development integration

`dev` consolidates reviewed changes for testing by SDK consumers. It starts from
`main` and runs its own CI workflow on every push.
Open a public pull request targeting `dev` for integration work, wait for all CI
checks to pass, resolve review findings, and squash-merge it. Never force-push
shared branches or bypass branch protections.

Changes intended for a release must also be reviewed in a pull request targeting
`main`. Testing against `dev` does not change the version published to npm; pin
an exact released version or reviewed commit when integrating a consumer.

## Releases

Maintainers release from `main`: bump the version and CHANGELOG in a PR, merge it, tag the merge commit `vX.Y.Z`, create the GitHub release, and publish to npm.

## Project Structure

Each module under `src/` follows a consistent layout:

```
src/module-name/
├── index.ts           Public API exports
├── *.ts               Implementation files
├── types.ts           TypeScript types (if needed)
├── tests/             Test files (*.test.ts)
├── examples/          Runnable examples
└── README.md          Module documentation
```

When adding a new module, follow this structure. Export public APIs from the module's `index.ts`, then re-export from the root `index.ts`.

## Code Style

- **TypeScript strict mode** — no `any` types without justification.
- **Explicit exports** — every module has a clear public API surface through its `index.ts`.
- **Descriptive naming** — functions, types, and variables should be self-documenting.
- **Error handling** — use typed error classes (see `src/wallet-creation/errors.ts` for the pattern). Don't throw raw strings.
- **No custom crypto** — all cryptographic operations use audited libraries (`@noble/curves`, `@noble/hashes`). Never implement your own cryptographic primitives.

## Reporting Issues

When filing an issue, include:

- What you expected to happen
- What actually happened
- Steps to reproduce
- Node.js version and environment (Node, browser, React Native)

If you're reporting a security vulnerability, **do not open a public issue**. Report it privately through the repository's **Security** tab ("Report a vulnerability").

## Becoming a Maintainer

Consistent contributors are invited to become maintainers. There's no formal application — just show up, contribute quality work, and help others.

## License

By contributing, you agree that your contributions will be licensed under the [Apache 2.0 License](./LICENSE).
