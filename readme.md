# Roon extension for Dynaudio Connect

This Roon extension controls speakers linked to a Dynaudio Connect, such as the Xeo 30:

- volume and mute, including changes made with the IR remote
- switching the speakers on and selecting the right input when playback starts
- standby

## Running with Docker

The image is published as [`ghcr.io/fjgalesloot/roon-extension-dynaudio`](https://github.com/fjgalesloot/roon-extension-dynaudio/pkgs/container/roon-extension-dynaudio) for `amd64`, `arm64`, `arm/v7` and `arm/v6`, so it runs on PCs, NASes and every Raspberry Pi, including the Pi 1 and Zero. Docker picks the right one automatically. GitHub Actions builds it on every push: `latest` follows `master`, other branches get a tag with the branch name (`/` becomes `-`), and a git tag `v1.2.3` is published as `1.2.3` and `1.2`.

```
docker run -d \
  --name roon-extension-dynaudio \
  --network host \
  --restart unless-stopped \
  -v roon-dynaudio-config:/usr/src/app/config \
  ghcr.io/fjgalesloot/roon-extension-dynaudio
```

Two things matter here:

- `--network host` is required. Roon discovers extensions over UDP broadcast on the local network, which does not work from Docker's default bridge network. (Host networking is Linux-only; on Docker Desktop for Mac/Windows the extension will not be discovered.)
- The volume on `/usr/src/app/config` persists the Roon pairing and the extension settings. Inside the image `config.json` is a symlink into that directory, so without the volume you have to re-authorize the extension in Roon every time the container is recreated.

### docker compose

A ready-to-use [docker-compose.yml](docker-compose.yml) is included in this repo:

```yaml
services:
  roon-extension-dynaudio:
    build: .
    image: ghcr.io/fjgalesloot/roon-extension-dynaudio:${TAG:-latest}
    container_name: roon-extension-dynaudio
    network_mode: host
    restart: unless-stopped
    volumes:
      - config:/usr/src/app/config

volumes:
  config:
```

Start it with:

```
docker compose up -d
```

Because it has both `build:` and `image:`, `docker compose up` builds from the local `Dockerfile` and tags the result `ghcr.io/fjgalesloot/roon-extension-dynaudio`. To pull the published image instead of building, run `docker compose pull` (or drop the `build:` line).

#### Tagging a build with the git branch

The tag comes from the `TAG` variable and defaults to `latest`. Set it to the current branch to keep branch builds apart:

```
TAG=$(git rev-parse --abbrev-ref HEAD | tr '/' '-') docker compose build
```

In PowerShell:

```
$env:TAG = (git rev-parse --abbrev-ref HEAD) -replace '/', '-'; docker compose build
```

Docker tags cannot contain `/`, so branch names like `feature/foo` have to be rewritten (here to `feature-foo`) — that is what the `tr`/`-replace` does.

Compose also reads a `.env` file next to `docker-compose.yml`, so writing `TAG=<branch>` there makes the setting stick for subsequent `docker compose` commands. Note that `TAG` must be set for `up`/`pull` too, otherwise Compose looks for the `latest` tag.

### Building the image yourself

```
git clone https://github.com/fjgalesloot/roon-extension-dynaudio.git
cd roon-extension-dynaudio
docker compose build
```

Or without compose:

```
docker build -t roon-extension-dynaudio .
```

After changing the source, rebuild and recreate the container with:

```
docker compose up -d --build
```

## Running without Docker

### Requirements

- Node.js
- NPM
- git

### Installation

```
git clone https://github.com/fjgalesloot/roon-extension-dynaudio.git
cd roon-extension-dynaudio
npm install
```

### How to run

`node-recovery.sh` restarts the extension if it crashes; this is also what the container runs.

Run in console:

`bash node-recovery.sh`

Run in the background:

`nohup bash node-recovery.sh >/dev/null 2>&1 &`

## Setup in Roon

Once the extension is running, enable it in Roon under *Settings → Extensions* and open its settings:

- **IP Address**: the IP address of the Dynaudio Connect. Give it a fixed address in your router.
- **Zone**: the Connect zone (Red, Green or Blue) to control.
- **Input Source**: the input that Roon plays through. It is selected when playback starts.
- **Connection**: set this to *Released for the Dynaudio app* when you want to use that app, and back to *Connected* afterwards. Restarting the extension also takes the connection back.

Then assign "Dynaudio Connect" as the volume control (and source control) of your zone under *Settings → Audio → Device setup*.

### Upgrading from version 2 or older

The extension has a new ID, so Roon sees it as a new extension. Enable it under *Settings → Extensions* and choose "Dynaudio Connect" again as the volume and source control of your zone. The extension's own settings, such as the IP address, are kept.

### The connection to the Connect

The Connect is reported to accept only one connection at a time. The extension keeps that connection open, because that is how it hears about changes made with the remote. After it connects, it can take several seconds before the real volume appears in Roon.

## Development

```
npm install
npm test
```

[docs/PROTOCOL.md](docs/PROTOCOL.md) describes the protocol and how each detail is known. The scripts in [tools](tools) were used to measure it.

## Acknowledgements

Forked from [naepflin/roon-extension-dynaudio](https://github.com/naepflin/roon-extension-dynaudio) by Ivo Näpflin, who wrote the original extension in 2018. The connection, protocol and Roon code have since been rewritten.

Shoutout to Muffinman whose [Dynaudio Connect API](https://github.com/therealmuffin/dynaudio-connect-api) has made it much easier to build this extension.

## License

Apache 2.0
