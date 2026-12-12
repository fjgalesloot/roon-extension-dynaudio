# Plan

What still has to be done. Open questions about the protocol are in [PROTOCOL.md](PROTOCOL.md#open-questions).

## 1. Release 3.0.0

- [x] Check on real speakers: starting playback from standby switches them on and selects the input.
- [ ] Check with the real Roon server, with and without `ROON_HOST`: the pairing survives the update, and the settings screen, volume and source control work.
- [ ] Check on real speakers: volumes above 25, up to 34, set from Roon.
- [x] Create a Docker Hub access token and save it as the secret `DOCKERHUB_TOKEN` in the GitHub repository. Without it no image is published.
- [ ] Merge [PR #2](https://github.com/fjgalesloot/roon-extension-dynaudio/pull/2) into `master`.
- [ ] Check the first automatic release: image tags `latest`, `3.0.0` and `3.0` on both `ghcr.io` and Docker Hub, and the GitHub release `v3.0.0`.
- [ ] Use `latest` at home instead of `connect-protocol`, then delete that branch and its image tag.

## 2. Control from Home Assistant over MQTT

On its own branch. The extension owns the only connection to the Connect, so Home Assistant has to go through it.

- [ ] Connect to an MQTT broker. Address and login come from environment variables; without them MQTT is off.
- [ ] Support TLS, and check the certificate. Never log the password.
- [ ] Check every value that arrives over MQTT, as `lib/roon-controls.js` does for Roon: a wrong message may not crash the extension or change the volume.
- [ ] Describe in the readme how to give the extension its own broker user, with access to only its own topics and its discovery topics.
- [ ] Announce the entities through MQTT discovery: volume (number), mute and power (switches), input (select), and a switch that releases the connection for the Dynaudio app.
- [ ] Use the serial number from the [UPnP description](PROTOCOL.md#upnp) as the unique ID, so that Home Assistant keeps recognizing the device when its IP address changes. Decide what to do when the Connect does not answer.
- [ ] Show the entities as unavailable while the extension or the Connect is not reachable.
- [ ] Describe the setup in the readme and add the variables to `docker-compose.yml`.
- [ ] Combine the entities in a template media player in Home Assistant, because MQTT discovery has no media player. Document an example.

## 3. Get listed in the Roon Extension Manager

Goal: users can install the extension from Roon. The [list of extensions](https://github.com/TheAppgineer/roon-extension-manager/wiki/Extension-Repository) comes from `repository.json` in [TheAppgineer/roon-extension-repository](https://github.com/TheAppgineer/roon-extension-repository). A pull request on that file adds an extension.

The Extension Manager needs the image on Docker Hub. From a `ghcr.io/...` name it would take the wrong part as the container name, and all listed extensions use Docker Hub. `release.yml` therefore publishes the images from `master` to both.

- [ ] Check after the first release that `fjgalesloot/roon-extension-dynaudio:latest` on Docker Hub is the new version. The old one is from 2021 and only for amd64.
- [ ] Test the entry below in the Extension Manager with a [local repository file](https://github.com/TheAppgineer/roon-extension-manager/wiki/Development#using-local-repository-files--v070). Check that it installs, that Roon finds it and that the settings survive an update.
- [ ] Open the pull request, with this entry in the category "Device Control":

  ```json
  {
      "author": "Floris Jan Galesloot",
      "display_name": "Dynaudio Connect",
      "description": "Roon volume and source control for speakers linked to a Dynaudio Connect, such as the Xeo 30",
      "image": {
          "repo": "fjgalesloot/roon-extension-dynaudio",
          "tags": {
              "amd64": "latest",
              "arm": "latest",
              "arm64": "latest"
          },
          "binds": [
              "/usr/src/app/config/config.json"
          ],
          "options": {
              "env": {
                  "ROON_HOST": ":Roon Server IP address (optional)"
              }
          }
      }
  }
  ```

  The pull request goes to the branch `v1.x` and also raises `version` in `repository.json`. Version 1.0.20 is already used by the open [pull request 25](https://github.com/TheAppgineer/roon-extension-repository/pull/25), so check the number just before opening ours.
- [x] Add `ROON_HOST` to the entry under `options.env`, and check that it can be left empty.
- [x] Check in a container without network that the extension starts with the empty `config.json` that the Extension Manager creates, and that settings in it survive a new container.
- [ ] After MQTT is done: add its environment variables to the entry under `options.env`, as `"NAME": "default:Description"`.
- [ ] Optional: start a topic on the Roon Labs Community. Most listed extensions link to one.

## Later

- [ ] Find the Connect automatically through [UPnP](PROTOCOL.md#upnp), so that users do not have to look up its IP address. Best done before the extension is listed in the Extension Manager.
  - [ ] Keep the IP address setting for networks where the search finds nothing, such as Docker Desktop, and for homes with more than one Connect.
  - [ ] Only read a description from the device that answered, and check what it contains: any device on the network can answer.
- [ ] Find out why mute can take 4 to 12 seconds after several quick presses. The log now shows what each speaker reports: either a report is missing, or the two speakers briefly disagree.
