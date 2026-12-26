# TimeLimit-Server

This is the server for the connected mode in TimeLimit.

This Readme became too long. Due to that, it was split into [mutliple files](https://codeberg.org/timelimit/timelimit-server/src/branch/master/docs/usage).

### Usage Docker

```shell
$ docker pull ghcr.io/michaelsp/timelimit-server/timelimit:v1.17.0
```

[Latest Docker image version](https://github.com/MichaelSp/timelimit-server/pkgs/container/timelimit-server%2Ftimelimit)

### App releases

Pushes to `master` release the Docker image and GitHub release when commits since the last stable app tag warrant one. Conventional `feat` commits increment the minor version; `fix` and `perf` increment the patch version. A conventional commit with `!` after its type or scope, or a `BREAKING CHANGE:` or `BREAKING-CHANGE:` footer, increments the major version. The highest applicable increment wins; other commits do not trigger a release. Versions start from `v0.0.0` and use `vMAJOR.MINOR.PATCH` tags. Chart releases are separate.

Release publishing recovers interrupted releases on the next run. Registry-enforced immutable version tags are required to protect against concurrent external writers; the workflow checks for conflicts but cannot make GHCR tag promotion atomic. Do not rerun runs from the old release workflow after this change: they do not participate in the new queue or reservation protocol. Protect release tags from updates and deletion and restrict package write access to reduce the risk from legacy runs and other writers.

### Usage Helm

```
helm repo add timelimit https://michaelsp.github.io/timelimit-server/
helm install timelimit timelimit/timelimit
```

Please find [the `values.yaml` here](charts/timelimit/values.yaml).
