#!/bin/sh
# Starts the extension in the container without root rights. Root is only needed
# to take over the config directory: volumes made by older versions belong to
# root, and the Roon library silently loses the settings if it cannot write them.

if [ "$(id -u)" = 0 ]; then
    chown -R node:node config || echo "Cannot change the owner of the config directory" >&2
    exec su node -s /bin/sh -c "exec sh docker-start.sh"
fi

# config.json contains the token that gives access to the Roon server
umask 077
[ ! -f config/config.json ] || chmod 600 config/config.json
exec sh node-recovery.sh
