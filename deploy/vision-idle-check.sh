#!/bin/bash
# Switch this GPU server off once it has held no training for 5 minutes in a row.
# Installed on every GPU server as /usr/local/bin/vision-idle-check.sh, run every minute by
# vision-idle.timer (deploy/vision-idle.timer). A copy deletes itself when it switches off.
IDLE_MINUTES=5
# Just switched on: time for the worker to start and pick up the waiting training
GRACE_SECONDS=240
F=/var/tmp/vision-idle-count

# Trainings this server holds, as the worker writes them (covers copying the photos and saving the
# model too); the process list as well, for a worker that doesn't write the file
active=$(docker exec training-worker cat /tmp/vision-active-trainings 2>/dev/null)
if [ "${active:-0}" -gt 0 ] 2>/dev/null \
  || docker top training-worker 2>/dev/null | grep -qE 'train\.py|train_rfdetr\.py|prepare_rfdetr_dataset\.py'; then
  echo 0 > "$F"; exit 0
fi
if [ "$(awk '{print int($1)}' /proc/uptime)" -lt "$GRACE_SECONDS" ]; then echo 0 > "$F"; exit 0; fi

n=$(( $(cat "$F" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$F"
if [ "$n" -ge "$IDLE_MINUTES" ]; then echo 0 > "$F"; shutdown -h now; fi
