#!/bin/bash
# Start GPU training servers when trainings are waiting in the queue (they switch themselves off when
# idle, so nothing is paid for while nobody trains). One server runs SLOTS trainings side by side; when
# more people train together, more servers start, up to MAX_SERVERS.
# Every server is a copy made from our saved image (AMI), first in Ohio, then in Ireland, always the same
# GPU type. Mumbai was dropped on 16 Dec 2026: AWS rarely has a GPU free there (availability score 1 of
# 10, against 9 in Ohio and Ireland). A copy deletes itself when it switches off (shutdown = terminate),
# and any copy found stopped is deleted here.
# Never on the CPU. AWS's own limit (the G-instance quota) can allow fewer servers than MAX_SERVERS: a
# region that is full or at its limit is skipped, and whoever is left waits in the queue.
# While AWS has no GPU to give anywhere, the marker file tells the app, so the student sees why.
# Every attempt is written to gpu-tracking/dispatch.jsonl for the superadmin GPU tab.
# Installed on the main server as /usr/local/bin/vision-gpu-dispatch.sh (timer: every 2 minutes).
set -u
SLOTS=4        # trainings per GPU server: keep equal to GPU_SLOTS in utils/trainingSlots.js
MAX_SERVERS=5  # most GPU servers on at once, everywhere together: the ceiling on what a rush costs
TYPE=g4dn.xlarge
PROFILE=vision-api-ec2
ROOT_DEVICE=/dev/xvda
BOOT=/usr/local/bin/vision-gpu-boot.sh # run by each new server as it boots: gets it ready minutes sooner
# Where servers are made, tried in this order: "region ami security-group subnet:zone subnet:zone ..."
# (each needs a copy of the AMI, a VPC peered with Mumbai, where the data is, and the G-instance quota)
PLACES=(
  "us-east-2 ami-05cfcb7d19a5d3ca3 sg-0da085a9552d8e01f subnet-0c9999b390b009f52:us-east-2a subnet-0a346f10a36e3d824:us-east-2b subnet-0b5586265edd20d10:us-east-2c"
  "eu-west-1 ami-0679d4b16da99ae64 sg-0a4fefc3eb97bd9d5 subnet-02ad83adc0ada1af4:eu-west-1a subnet-0f8da818579979332:eu-west-1b subnet-0b7b7bae3b5caa159:eu-west-1c"
)
NO_GPU=/srv/vision/data/.gpu-no-capacity
LOG_DIR=/srv/vision/data/gpu-tracking
LOG=$LOG_DIR/dispatch.jsonl
mkdir -p "$LOG_DIR"

# One line per attempt: when, where, and what AWS said
log() { # region zone result instance message
  local msg=${5//\\/\\\\}; msg=${msg//\"/\\\"}; msg=$(printf '%s' "$msg" | tr '\n\r\t' '   ' | cut -c1-300)
  printf '{"at":"%s","region":"%s","zone":"%s","result":"%s","instanceId":"%s","waiting":%s,"message":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "$4" "${n:-0}" "$msg" >> "$LOG"
}
# What AWS said, in one short line
reason() {
  case "$1" in
    *InsufficientInstanceCapacity*) echo full ;;
    *VcpuLimitExceeded*|*InstanceLimitExceeded*) echo limit ;;
    *) echo error ;;
  esac
}

# Copies that switched off but weren't deleted (e.g. stopped by hand): their disk would cost money
cleanup() { # region
  for id in $(aws ec2 --region "$1" describe-instances \
    --filters Name=tag:Name,Values=vision-gpu-trainer Name=tag:Copy,Values=yes Name=instance-state-name,Values=stopped \
    --query 'Reservations[].Instances[].InstanceId' --output text 2>/dev/null); do
    aws ec2 --region "$1" terminate-instances --instance-ids "$id" >/dev/null && echo "deleted stopped copy $id in $1"
  done
}
# GPU servers starting or running in a region
on_in() { # region
  aws ec2 --region "$1" describe-instances \
    --filters Name=tag:Name,Values=vision-gpu-trainer Name=instance-state-name,Values=pending,running \
    --query 'length(Reservations[].Instances[])' --output text 2>/dev/null
}
# Start a copy from the AMI in one subnet; prints the instance id, or AWS's error
launch_copy() { # region ami sg subnet
  local boot=()
  [ -f "$BOOT" ] && boot=(--user-data "file://$BOOT")
  aws ec2 --region "$1" run-instances --image-id "$2" --instance-type "$TYPE" --subnet-id "$4" \
    --security-group-ids "$3" --iam-instance-profile Name="$PROFILE" \
    --instance-initiated-shutdown-behavior terminate \
    ${boot[@]+"${boot[@]}"} \
    --metadata-options HttpTokens=required,HttpPutResponseHopLimit=2,HttpEndpoint=enabled \
    --block-device-mappings "[{\"DeviceName\":\"$ROOT_DEVICE\",\"Ebs\":{\"DeleteOnTermination\":true}}]" \
    --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=vision-gpu-trainer},{Key=Copy,Value=yes}]' \
      'ResourceType=volume,Tags=[{Key=Name,Value=vision-gpu-trainer-copy}]' \
    --query 'Instances[0].InstanceId' --output text 2>&1
}

for entry in "${PLACES[@]}"; do set -- $entry; cleanup "$1"; done

n=$(docker exec vision-redis-1 redis-cli LLEN bull:train-model:wait 2>/dev/null)
if [ "${n:-0}" -le 0 ]; then rm -f "$NO_GPU"; exit 0; fi

# How many servers the waiting and running trainings need, less the ones already on
active=$(docker exec vision-redis-1 redis-cli LLEN bull:train-model:active 2>/dev/null)
need=$(( (n + ${active:-0} + SLOTS - 1) / SLOTS ))
[ "$need" -gt "$MAX_SERVERS" ] && need=$MAX_SERVERS
on=0
for entry in "${PLACES[@]}"; do
  set -- $entry
  b=$(on_in "$1") || exit 0
  on=$(( on + ${b:-0} ))
done
missing=$(( need - on ))
if [ "$missing" -le 0 ]; then rm -f "$NO_GPU"; exit 0; fi

# Places that said no in this round (full, or at our AWS limit) aren't asked again for the next server
declare -A SKIP

# Starts one server in the first place that has a GPU; fails when there is none anywhere
start_one() {
  local out pair entry subnet zone r ami sg
  # Any failure below (no capacity, our limit, or a missing permission) moves on to the next place
  for entry in "${PLACES[@]}"; do
    set -- $entry
    r=$1 ami=$2 sg=$3; shift 3
    for pair in "$@"; do
      subnet=${pair%%:*} zone=${pair#*:}
      [ -n "${SKIP[$r]:-}${SKIP[$zone]:-}" ] && continue
      if out=$(launch_copy "$r" "$ami" "$sg" "$subnet"); then
        log "$r" "$zone" started "$out" ""
        echo "started copy $out in $zone for $n waiting training(s)"
        return 0
      fi
      log "$r" "$zone" "$(reason "$out")" "" "$out"
      echo "$zone: $out"
      SKIP[$zone]=1
      [ "$(reason "$out")" = limit ] && SKIP[$r]=1 # the limit is for the whole region
    done
  done
  return 1
}

started=0
while [ "$started" -lt "$missing" ]; do
  start_one || break
  started=$((started + 1))
done

# "No GPU free" is only for students when nothing is on at all: otherwise they wait for a turn
if [ $((on + started)) -gt 0 ]; then rm -f "$NO_GPU"; exit 0; fi
touch "$NO_GPU"
exit 1
