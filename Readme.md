# TimeLimit-Server

This is the server for the connected mode in TimeLimit.

This Readme became too long. Due to that, it was split into [mutliple files](https://codeberg.org/timelimit/timelimit-server/src/branch/master/docs/usage).

### Usage Docker

```shell
$ docker pull ghcr.io/michaelsp/timelimit-server/timelimit:v1.17.0
```

[Latest Docker image version](https://github.com/MichaelSp/timelimit-server/pkgs/container/timelimit-server%2Ftimelimit)

### App releases

Pushes to `master` use the GitHub Tag Action to analyze commits since the previous stable app tag. Conventional `feat` commits increment the minor version; `fix` and `perf` increment the patch version. Breaking changes, including `!` after the type or scope and `BREAKING CHANGE:` or `BREAKING-CHANGE:` notes, increment the major version. The action's conventional-commit parser determines which notes count, including in commit bodies. The highest applicable increment wins; other commits do not trigger a release. The initial baseline is `v0.0.0`, and release tags use `vMAJOR.MINOR.PATCH`. Chart releases are separate.

The release workflow queues runs and has three jobs: create the version tag, build and push the Docker image, and publish the GitHub release. If the image or release job fails, use **Re-run failed jobs** on that run: successful jobs retain their outputs, so a failed image build uses the same tag and commit, and a failed GitHub release can be retried without rebuilding the image. Do not use **Re-run all jobs** to recover an interrupted release: the existing tag can change version selection. If the version/tag job fails after creating a tag, stop and inspect the tag, image and release before manual recovery; do not blindly delete or move tags. Not every partial failure is automatically recoverable.

GHCR image tags are mutable. The workflow checks the staged image digest before promoting a version tag and fails on conflicts, but GHCR tag promotion has no compare-and-swap operation. The workflow queue cannot protect against concurrent external writers; registry-enforced immutability is required for that protection. A rebuilt image can have a different digest on retry and require manual investigation. Restrict package write access and protect release tags from updates and deletion.

### Usage Helm

```
helm repo add timelimit https://michaelsp.github.io/timelimit-server/
helm install timelimit timelimit/timelimit
```

Please find [the `values.yaml` here](charts/timelimit/values.yaml).
