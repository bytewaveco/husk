# Run jobs in a container

The image runs one job and exits. It reads a JSON request from stdin and writes a JSON result to stdout. Use one container per job.

## Build

You need a Linux Docker daemon whose kernel has Landlock ABI 3 (6.2 or newer). Docker Desktop on Apple Silicon works. Nothing else needs to be installed.

```sh
docker build -t husk:review .
```

The build also runs the type check, tests, proofs and package checks. Pass `--build-arg TARGET=typescript` (or `javascript`, `python`, `cpython`) for a smaller image with one language.

## Run

```sh
printf '%s' '{"code":"return input.map((x: number) => x * x)","input":[2,3]}' | \
  docker run --rm -i --network=none --read-only --cap-drop=ALL \
    --security-opt=no-new-privileges --pids-limit=64 --cpus=1 \
    --memory=512m --memory-swap=512m husk:review typescript
```

```json
{ "ok": true, "value": [4, 9] }
```

Use all of those flags every time. They supply the [memory limit](https://docs.docker.com/engine/containers/resource_constraints/) for the whole job, the read-only root and the network isolation, which the image cannot set for itself. Keep secrets, host mounts and the Docker socket out of the container.

The last argument is `typescript`, `javascript`, `python` or `cpython`. A request has `code` and, optionally, `input`, `limits`, `timeoutMs`, `maxOutputBytes` and `filesystem`. [Host functions](files-and-host-functions.md#host-functions) are rejected.

The exit code is zero when `ok` is true. A request is limited to 25 MiB, and the whole job to 10 seconds. A job killed for using too much time or memory may exit without writing a result.

Run Husk from the container's own filesystem. In testing, workers on a directory mounted from a macOS host failed to start under Landlock.

## Check the image

```sh
node tools/test-container.mjs
```

This runs all four languages, denied writes and host functions, a timeout and a request that never finishes arriving.
