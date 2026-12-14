# Roon extension for Dynaudio Connect

This Roon extension controls speakers linked to a Dynaudio Connect, such as the Xeo 30:

- volume and mute, including changes made with the IR remote
- switching the speakers on and selecting the right input when playback starts
- standby

## Running with Docker

The image is published as [`ghcr.io/fjgalesloot/roon-extension-dynaudio`](https://github.com/fjgalesloot/roon-extension-dynaudio/pkgs/container/roon-extension-dynaudio) for `amd64`, `arm64`, `arm/v7` and `arm/v6`, so it runs on PCs, NASes and every Raspberry Pi, including the Pi 1 and Zero. Docker picks the right one automatically. GitHub Actions builds it on every push: `latest` follows `master`, other branches get a tag with the branch name (`/` becomes `-`), and a new version `1.2.3` on `master` is also published as `1.2.3` and `1.2`. The images from `master` are on [Docker Hub](https://hub.docker.com/r/fjgalesloot/roon-extension-dynaudio) as well, as `fjgalesloot/roon-extension-dynaudio`.

```
docker run -d \
  --name roon-extension-dynaudio \
  --network host \
  --restart unless-stopped \
  -e ROON_HOST=192.168.1.10 \
  -v roon-dynaudio-config:/usr/src/app/config \
  ghcr.io/fjgalesloot/roon-extension-dynaudio
```

Three things matter here:

- `ROON_HOST` is the IP address of your Roon server. You can leave it out, but it is recommended: see [Security](#security).
- `--network host` is required. Roon discovers extensions over UDP broadcast on the local network, which does not work from Docker's default bridge network. (Host networking is Linux-only; on Docker Desktop for Mac/Windows the extension will not be discovered.)
- The volume on `/usr/src/app/config` persists the Roon pairing and the extension settings. Inside the image `config.json` is a symlink into that directory, so without the volume you have to re-authorize the extension in Roon every time the container is recreated.

### docker compose

Save this as `docker-compose.yml`. You don't need the source code:

```yaml
services:
  roon-extension-dynaudio:
    image: ghcr.io/fjgalesloot/roon-extension-dynaudio:latest
    container_name: roon-extension-dynaudio
    network_mode: host
    restart: unless-stopped
    environment:
      ROON_HOST: 192.168.1.10 # the IP address of your Roon server
    read_only: true
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    cap_add:
      - CHOWN
      - SETGID
      - SETUID
    logging:
      driver: json-file
      options:
        max-size: 10m
        max-file: "3"
    volumes:
      - config:/usr/src/app/config

volumes:
  config:
```

Start it, or update to the newest image, with:

```
docker compose pull
docker compose up -d
```

### Building the image yourself

The [docker-compose.yml](docker-compose.yml) in this repo also has a `build:` line, so it can build the image from the source:

```
git clone https://github.com/fjgalesloot/roon-extension-dynaudio.git
cd roon-extension-dynaudio
docker compose up -d --build
```

Run the last command again after changing the source. Or without compose:

```
docker build -t roon-extension-dynaudio .
```

#### Showing the commit in Roon

To check that Roon uses your new build, pass the commit:

```
COMMIT=$(git describe --always --dirty --exclude '*') docker compose up -d --build
```

In PowerShell:

```
$env:COMMIT = git describe --always --dirty --exclude '*'; docker compose up -d --build
```

Roon then shows a version such as `3.0.0 (d659d19)` under *Settings → Extensions*, and so does the first line of `docker logs roon-extension-dynaudio`. With changes that are not committed yet, it is `3.0.0 (d659d19-dirty)`. Without `COMMIT`, only the version is shown.

The published branch images, such as `connect-protocol`, show the commit too. `latest` and the releases show only the version. To see the commit of any image:

```
docker inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' roon-extension-dynaudio
```

#### Tagging a build with the git branch

The tag comes from the `TAG` variable and defaults to `latest`. Set it to the current branch to keep branch builds apart:

```
TAG=$(git rev-parse --abbrev-ref HEAD | tr '/' '-') docker compose up -d --build
```

In PowerShell:

```
$env:TAG = (git rev-parse --abbrev-ref HEAD) -replace '/', '-'; docker compose up -d --build
```

Docker tags cannot contain `/`, so branch names like `feature/foo` have to be rewritten (here to `feature-foo`) — that is what the `tr`/`-replace` does.

Compose also reads a `.env` file next to `docker-compose.yml`, so writing `TAG=<branch>` there makes the setting stick for subsequent `docker compose` commands. Note that `TAG` must be set for every `up`/`pull`, otherwise Compose looks for the `latest` tag.

## Running without Docker

### Requirements

- Node.js
- NPM
- git

### Installation

```
git clone https://github.com/fjgalesloot/roon-extension-dynaudio.git
cd roon-extension-dynaudio
npm ci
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
- **Wait for speakers to switch on**: how long Roon is asked to wait with the music when the speakers were in standby. Increase it if you miss the beginning, and decrease it if the silence is too long.
- **Logging**: set this to *Detailed* to investigate a problem, such as a volume change that had no effect. The log then also shows each request from Roon, each use of the remote, and the damaged reports from the speakers that the extension ignored. It takes effect immediately.
- **Connection**: set this to *Released for the Dynaudio app* when you want to use that app, and back to *Connected* afterwards. Restarting the extension also takes the connection back.

Then assign "Dynaudio Connect" as the volume control (and source control) of your zone under *Settings → Audio → Device setup*.

### Upgrading from version 2 or older

The extension has a new ID, so Roon sees it as a new extension. Enable it under *Settings → Extensions* and choose "Dynaudio Connect" again as the volume and source control of your zone. The extension's own settings, such as the IP address, are kept.

### The connection to the Connect

The Connect is reported to accept only one connection at a time. The extension keeps that connection open, because that is how it hears about changes made with the remote. After it connects, it can take several seconds before the real volume appears in Roon.

### If a volume change has no effect

Some volume commands have no effect, probably because they get lost on the wireless link between the Connect and the speakers. The extension therefore sends the last volume again after 1, 2 and 4 seconds, and after that if one of the speakers reports another volume. If it happens often, try another place for the Connect, further from your router and other wireless equipment.

If it still goes wrong, set *Logging* to *Detailed* and look in the log after the next time (the times are in UTC):

```
docker logs --since 10m roon-extension-dynaudio
```

- No `Roon: set_volume` line: the request did not reach the extension. Check whether the Roon app was connected.
- `Roon: set_volume` and `Sent volume`, but `Speaker L reports` another volume: the command did not reach that speaker. Both speakers report, as `L` and `R`.

## Security

Use the extension only on a network that you trust. Do not forward its ports to the internet.

- **Set `ROON_HOST` to the IP address of your Roon server**, and give that server a fixed address in your router. The extension finds Roon by asking the whole network, and Roon has no way to check that an answer comes from a real server. Without `ROON_HOST`, any device on your network can therefore pretend to be one, and change the volume or the settings. If Roon runs on the same machine, use the address of that machine or `127.0.0.1`. A wrong address means that Roon does not find the extension.
- The connections to Roon and to the Connect are not encrypted. The Connect has no password either, so any device on your network can control it, also without this extension.
- `config.json` contains a token that gives the extension access to your Roon server. Do not share it. Versions before 3.0.0 also wrote this token to the log.
- In the container, the extension does not run as root.

The extension listens on UDP port 9003 for Roon discovery. It connects to your Roon server, and to the Connect on TCP port 1901.

## Development

```
npm ci
npm test
```

To release a version, raise the version number and get that change into `master`:

```
npm version minor --no-git-tag-version
```

GitHub Actions sees that the version in `package.json` has no git tag yet. It publishes the image as, for example, `3.1.0` and `3.1` besides `latest`, and then creates the GitHub release `v3.1.0` with its git tag and a list of changes. Roon shows the same version. Without a new version number, only `latest` is updated.

[docs/PROTOCOL.md](docs/PROTOCOL.md) describes the protocol and how each detail is known. The scripts in [tools](tools) were used to measure it.

## Acknowledgements

Forked from [naepflin/roon-extension-dynaudio](https://github.com/naepflin/roon-extension-dynaudio) by Ivo Näpflin, who wrote the original extension in 2018. The connection, protocol and Roon code have since been rewritten.

Shoutout to Muffinman whose [Dynaudio Connect API](https://github.com/therealmuffin/dynaudio-connect-api) has made it much easier to build this extension.

## License

Apache 2.0
