# TimeLimit-Server

This is the server for the connected mode in TimeLimit.

This Readme became too long. Due to that, it was split into [mutliple files](https://codeberg.org/timelimit/timelimit-server/src/branch/master/docs/usage).

### Usage Docker

```shell
$ docker pull ghcr.io/michaelsp/timelimit-server/timelimit:v2.44.0
```

[Latest Docker image version](https://github.com/MichaelSp/timelimit-server/pkgs/container/timelimit-server%2Ftimelimit)

### Releases

Pushes to `master` build the image at `ghcr.io/michaelsp/timelimit-server/timelimit` and update a draft GitHub release. App release tags use `docker-v2.x`; the first Docker-tagged version is calculated from the previous app release `v2.44.0`, and subsequent versions use Docker tags.

Every Monday at 08:00 UTC, or when manually triggered, the release workflow publishes the Helm chart and then the draft release. Chart versions are independent of app versions and continue in the `v4.x` series. Charts are available through the Helm Pages repository below and as OCI artifacts at `ghcr.io/michaelsp/timelimit-server/charts/timelimit`. The release workflow does not publish an npm package.

Published charts pin the default application image to the release digest. Setting `image.tag` selects a different image tag without inheriting that digest. If publishing partially fails, the draft is frozen until publishing resumes; the workflow then catches up on later pushes.

### Usage Helm

```
helm repo add timelimit https://michaelsp.github.io/timelimit-server/
helm install timelimit timelimit/timelimit
```

Please find [the `values.yaml` here](charts/timelimit/values.yaml).
