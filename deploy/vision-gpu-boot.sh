#!/bin/bash
# Runs once when a new GPU server boots: reads what a training needs into memory, many pieces at a time.
# A new server's disk is filled from the saved image only when something is first read, so without
# this the first training waits about 5 minutes. Installed on the main server as
# /usr/local/bin/vision-gpu-boot.sh; the dispatch script passes it to every server it makes.
# The list belongs to one GPU image (make it with record-gpu-warm-list.sh); without it, nothing happens.
L=/srv/vision/data/gpu-tracking/warm-gpu-9a37229.list
for i in $(seq 30); do [ -f "$L" ] && break; sleep 1; done
[ -f "$L" ] || exit 0
python3 - "$L" <<'P' > /var/log/vision-warm.log 2>&1
import os, sys, time
from concurrent.futures import ThreadPoolExecutor
t = time.time()
def read(line):
    try:
        start, size, path = line.rstrip('\n').split('\t')
        fd = os.open(path, os.O_RDONLY)
        try:
            return len(os.pread(fd, int(size), int(start)))
        finally:
            os.close(fd)
    except (OSError, ValueError):
        return 0
with open(sys.argv[1]) as f, ThreadPoolExecutor(64) as pool:
    total = sum(pool.map(read, f))
print(f'{total // 1048576} MB ready after {time.time() - t:.0f} s, server up {open("/proc/uptime").read().split(".")[0]} s')
P
