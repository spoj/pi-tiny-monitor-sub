# Changelog

## [0.2.2]

- Remove unused session headers when Pi fails to launch. Give concurrent workflow runs separate staging files.

## [0.2.1]

- Keep one helper directory on PATH in nested sessions.
- Scope workflow answers to the working directory as well as the Pi profile. Older cached answers will not be reused.
- Report child startup failures instead of broken pipes when sending long prompts.

## [0.2.0]

- Keep children of unsaved sessions in memory and support explicit `pi-sub --no-session`.
- Start children before Pi has created the session directory.
- Separate workflow caches by Pi profile and fail fast on invalid concurrency or call limits.
