#!/bin/sh
set -e
mkdir -p /data/uploads/temp
if [ "$(id -u)" = "0" ]; then
  chown -R appuser:appuser /data/uploads
  exec gosu appuser "$@"
fi
exec "$@"
