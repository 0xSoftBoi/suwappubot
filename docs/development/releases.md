# Releases

The app uses calendar versions: `vYYYY.MM.PATCH`, for example `v2026.12.0`. A release
is a signed snapshot of the source. It does not deploy: Railway deploys `main`
continuously. The SDK packages have their own versions, published by `publish-sdk.yml`
from other `v*` tags (for example `v0.5.0`).

## Cut a release

1. Check that `main` is green and move the `[Unreleased]` notes in `CHANGELOG.md` under
   the new version.
2. `git tag v2026.12.0 && git push origin v2026.12.0`

The tag has to point at a commit that is on `main`; the workflow refuses to sign anything
else. `.github/workflows/release.yml` then publishes a GitHub Release with a source archive, a
CycloneDX SBOM, and a `.sigstore.json` signature for each. No secret or setting is needed.

## Verify a download

```bash
TAG=v2026.12.0
cosign verify-blob \
  --bundle suwappubot-$TAG.tar.gz.sigstore.json \
  --certificate-identity "https://github.com/0xSoftBoi/suwappubot/.github/workflows/release.yml@refs/tags/$TAG" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  suwappubot-$TAG.tar.gz
```

This proves that this repository's release workflow built the file from that tag. The
SBOM verifies the same way.
