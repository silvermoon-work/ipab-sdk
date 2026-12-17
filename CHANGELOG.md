# Changelog

All notable changes to this repository are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Added standalone `@ipab/viewer-sdk` (`packages/viewer-sdk`) with unified Node
  (`defineViewer`, `runViewer`, `createViewerSession`, `createViewerMcpServer`,
  Agent-only editing/save/draft/in-place `load_bundle` live sync) and
  pure-browser (`/view`: `bootViewer`, `subscribeViewerSessionUpdates`, and
  dual-strategy `mountViewerSelection` with Shadow DOM glyph icon buttons, i18n
  labels, multi-select per-item comments, and send-and-clear feedback).

## [0.1.0] - 2026-12-17

### Changed

- Aligned core IPAB dependencies (`@ipab/app-protocol`, `@ipab/bundle`,
  `@ipab/bundle-builder`, `@ipab/cli`, and `@ipab/ipfs-store`) to published
  `0.1.0` releases via the `catalog:` protocol in `pnpm-workspace.yaml`.
- Prepared all five SDK deliverables (`@ipab/app-sdk`,
  `@ipab/bundle-preview-ui`, `@ipab/mcp-apps-sdk`, `@ipab/open-sdk`, and
  `@ipab/web-app-sdk`) for `0.1.0` GA release.
- Replaced relative cross-package links in package READMEs with absolute GitHub
  URLs for npmjs.com compatibility and removed pre-`0.1.0` release-candidate
  migration notices.

### Removed

- Clean-slate removal of pre-`0.1.0` legacy compatibility adapters
  (`legacy-adapter` in `@ipab/app-sdk` and legacy `WebAppContext` adaptation in
  `@ipab/web-app-sdk`).
- Clean-slate removal of deprecated `EmbeddedView` APIs in favor of the
  canonical embedded session host bridge (`createEmbeddedSessionHostBridge`).

### Added

- Unified MIT `LICENSE` files attributed to `silvermoon.work team` across the
  repository root and all five deliverable packages.
- Added root `SECURITY.md` and `CHANGELOG.md`.
- Added tailored npm `keywords` metadata to all five `packages/*/package.json`
  manifests.
- Documented package subpath exports across READMEs, including
  `@ipab/app-sdk/protocol`, `@ipab/open-sdk/editor`,
  `@ipab/open-sdk/editor/view`, `@ipab/open-sdk/mcp-apps`, and
  `@ipab/open-sdk/mcp-apps/view`.
