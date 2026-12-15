# Security review — 15 December 2026

Baseline: local snapshot `84f9f070e002c50cc7ee5cd313c35f8c6ffbd61b`
(`security(deps): patch Go and serde_json advisories (#226)`), on the existing
`dot/BSB-better-service-base-c23f465ad069` branch. This is a shallow checkout
with no local master ref; remote master freshness and older commit diffs could
not be verified. No GitHub actions or publication were performed.

## Finding and fixes

**Medium — native publishers can disclose files outside the project.**
Plugin documentation metadata flowed into filesystem reads and then public
Registry upload bodies without project containment:

| Runtime | Evidence / fixed code | Regression coverage |
| --- | --- | --- |
| Python | `python/src/bsb/registry_client.py:228`, previously joined metadata paths directly to the project root and eagerly read README; `python/src/bsb/publication_files.py:7` now validates and bounds reads. | `python/tests/test_publication_files.py`; `python/tests/test_registry_client.py` |
| Go | `go/tooling/registry.go:255`, previously accepted absolute documentation paths and used `os.ReadFile`; `readDocumentation` now uses `os.OpenRoot` to confine resolution. | `go/tooling/registry_test.go:13` |
| .NET | `dotnet/BSB/Tooling/BsbCli.cs:103`, previously used `Path.GetFullPath` without containment; now rejects absolute/outside paths and links in every project-relative component. | `dotnet/tests/RuntimeTests/Program.cs:362` |
| Rust | `rust/cli/src/tooling.rs:301`, previously passed `cwd.join(path)` directly to the bounded reader; canonical containment now precedes reading. | Inline `publication_tests` in `rust/cli/src/tooling.rs` |

Absolute paths, traversal, and symlink escapes could unintentionally publish a
readable external file when the owner publishes a plugin. This requires an
authorized publish operation; it is not an unauthenticated remote file reader.
Tests use harmless fixture text. Python and Go also bound documentation reads
before accumulating the full file; Python limits the file count to 20 and skips
all documentation reads for Vault publication. .NET adds an early byte-size
check alongside its existing character limit. Ordinary project-relative files
remain supported. .NET deliberately rejects internal documentation links too.
Python/Rust canonical checks and .NET component checks assume the local tree is
not concurrently mutated by another process during publication; Go's rooted
filesystem API also protects path resolution against concurrent link changes.

## Comparison and review coverage

Compared with `docs/security-review-2026-11.md`,
`docs/dependency-review.md`, and the available baseline commit subject:

- The November Node publication-path fix was not applied to these four native
  publishers. This change extends that boundary to their documentation reads.
- Source checks of Vault session/CSRF handling, password verification and runtime
  binding, Registry authorization/publication validation and image visibility,
  Node plugin loading/bootstrap, native HTTP origin/redirect handling, encrypted
  Vault caches, container users, and pinned CI actions found no additional
  source-backed fix justified in this pass. This is source review, not live
  authentication, broker, container, or end-to-end testing.
- November's unknown-runtime audit-capacity issue has since changed:
  `vault.ts:1337` shares unknown-key throttling and `vault.ts:1862` aggregates audit
  failures by five-minute bucket. The file Registry now has a persistent compact
  index (`db/file.ts:621`), although metadata filtering still traverses index
  records. Neither older issue should be repeated as if its original
  implementation were unchanged.
- Dependency versions have advanced since the November report. No downgrade,
  speculative dependency override, or audit suppression was added. Current
  advisories could not be queried, so this review cannot declare dependencies
  vulnerability-free. Existing mutable base-image tags and image-scanning/SBOM
  follow-ups still require a coordinated release change.

## Verification and blockers

Passed:

- `python3 python/tests/test_publication_files.py`: **3 tests**, covering valid
  files/internal links, parent/absolute/file-link/directory-link escapes,
  oversize files and directories.
- `python3 -m compileall -q python/src python/tests`.
- `npm run ws:check-lockfiles`.
- `node --check nodejs/entrypoint.js`, `sh -n nodejs/entrypoint.sh`,
  `bash -n scripts/test-container-permissions.sh`.
- Go edits formatted with `gofmt`; scoped `git diff --check` passes.

Unavailable or blocked:

- Full Python suite/integration regression: neither pytest nor pip is installed.
- Node build/base tests: dependencies absent (`tsc`, `cross-env` missing).
  The dependency-free runner regression also fails because sandboxed Node
  subprocess creation returns `spawnSync node EPERM`.
- npm advisory audit: registry DNS fails with `EAI_AGAIN`. Other live dependency
  audits cannot run without their tools/dependencies/network.
- Go tests/vet/govulncheck: installed Go binary cannot find GOROOT.
- Rust tests/clippy/audit: cargo toolchain unavailable.
- .NET build/runtime tests/NuGet audit: dotnet toolchain unavailable.
- Container builds/permission tests: Docker daemon socket access denied.
- Older history/master freshness: shallow checkout, no local master ref.
- Staging/commit: `git add` fails creating `.git/index.lock` because `.git` is
  read-only. Git also has no configured author identity or signing key. No commit
  was created; changes remain unstaged. An unsigned commit or invented identity
  would violate the supplied account policy.

Nine implementation/test files plus this report were changed. Pre-existing
`.claude` and `plugins/nodejs/demo-todo-app/.env.axiom.example` changes were left
untouched. The latter is denied by the filesystem policy; diff checks were
scoped to this review's files.
