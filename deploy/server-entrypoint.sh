#!/bin/sh
set -eu

if [ -n "${SB_NOTES_DIR:-}" ] && [ -z "${SB_NOTES_REMOTE:-}" ] &&
   [ -d "$SB_NOTES_DIR" ] && [ -z "$(ls -A "$SB_NOTES_DIR")" ]; then
  git -C "$SB_NOTES_DIR" init --initial-branch="${SB_NOTES_BRANCH:-main}"
  git -C "$SB_NOTES_DIR" -c user.name=SecondBrain \
    -c user.email=secondbrain@localhost commit --allow-empty --no-gpg-sign \
    -m "Initialize Second Brain notes"
fi

exec "$@"
