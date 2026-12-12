# Everything that has to be executed happens in this stage, on the platform of
# the build machine. The dependencies are pure JavaScript, so the result can be
# copied into an image for any architecture without emulation. A dependency with
# native code would have to be installed in the final stage instead.
FROM --platform=$BUILDPLATFORM node:22@sha256:a9d1a8d55c021ed343f07bf360b214da01a663c00e1ea1ab925e64b296611a31 AS build
WORKDIR /usr/src/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Only what is needed, so that local files such as .env never end up in the image
COPY app.js docker-start.sh node-recovery.sh ./
COPY lib lib
# config.json lives in the config directory, which is meant to be a volume
RUN mkdir -p config && ln -sf /usr/src/app/config/config.json config.json

# Alpine with Node 22 is the only official image that also covers the oldest
# Raspberry Pis (arm/v6). Node 24 images have no 32-bit ARM variant at all.
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498
WORKDIR /usr/src/app
COPY --from=build /usr/src/app ./
# Passed to local builds (see the readme) and branch images, not to latest and
# releases. Roon and the log then show the commit after the version. GitHub
# Actions replaces the label in all published images.
ARG COMMIT=
ENV COMMIT=$COMMIT
LABEL org.opencontainers.image.revision=$COMMIT
# Alpine has no bash
CMD ["sh","docker-start.sh"]
