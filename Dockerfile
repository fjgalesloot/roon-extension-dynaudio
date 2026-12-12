# Everything that has to be executed happens in this stage, on the platform of
# the build machine. The dependencies are pure JavaScript, so the result can be
# copied into an image for any architecture without emulation. A dependency with
# native code would have to be installed in the final stage instead.
FROM --platform=$BUILDPLATFORM node:22 AS build
WORKDIR /usr/src/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .
# config.json lives in the config directory, which is meant to be a volume
RUN mkdir -p config && ln -sf /usr/src/app/config/config.json config.json

# Alpine with Node 22 is the only official image that also covers the oldest
# Raspberry Pis (arm/v6). Node 24 images have no 32-bit ARM variant at all.
FROM node:22-alpine
WORKDIR /usr/src/app
COPY --from=build /usr/src/app ./
# Alpine has no bash
CMD ["sh","node-recovery.sh"]
