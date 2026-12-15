# App repository fixture

`apps/` is a snapshot of the official
[`codx-cloud-engine-apps`](https://github.com/codx-junior/codx-cloud-engine-apps)
repository used by engine tests. Tests point `CJ_APP_OFFICIAL_REPO` at this
folder so they exercise the real official-source loader without network access.

Update the snapshot when the official app repository changes.
