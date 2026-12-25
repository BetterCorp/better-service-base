# Proposed manual BSB registry sync

Tag publication builds and publishes the packages and images. The release
summary reports that registry sync is deferred. No release job uses the BSB
registry token. A separate manual workflow registers the Node plugin schemas.

## Before enabling

Choose the trusted SSH release signer. Set the repository variable
`BSB_RELEASE_SSH_PUBLIC_KEY` to the Ed25519 public key in OpenSSH format
without a comment. Keep the existing `BSB_REGISTRY_TOKEN` secret scoped to
registration. Protect the default branch and restrict workflow dispatch to
trusted operators. No repository settings are changed by this proposal.

## Operator checks

1. Confirm the hosted BSB registry is ready for the release's schemas and
   licence strings. Check the target, publisher identity and previous sync
   results before authorizing a write.
2. Select **Registry sync** on `master`. Supply the exact stable tag
   (for example `v1.2.3`) and the numeric ID of its successful **Release**
   tag push. A workflow dispatch of Release, a failed release, a prerelease
   or expired package archives cannot be used.
3. The workflow verifies the signed annotated tag and its commit against
   the run, checks every expected archive against the published npm digest,
   and validates the package contents. It restores the archives over the
   signed source tree for manifests and documentation. No package or image
   is rebuilt or republished.
4. Review the job summary. The tests package participates in integrity
   checks only. Policy exclusions appear in the report. One registration
   failure fails the job even when other plugins succeeded.

Registry writes are per plugin and can be partial. A failure during image
upload can follow a successful schema registration. Reconcile the reported
results with the registry before deciding whether another sync is safe.
Do not rerun release publication to retry registration. The workflow cannot
undo a completed registration or backfill an earlier failed release.
