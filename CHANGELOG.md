# Changelog

## [0.2.0]

- Keep children of unsaved sessions in memory and support explicit `pi-sub --no-session`.
- Start children before Pi has created the session directory.
- Separate workflow caches by Pi profile and fail fast on invalid concurrency or call limits.
