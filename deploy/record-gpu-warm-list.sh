#!/bin/bash
# Makes the list vision-gpu-boot.sh reads: what a short training on made-up photos opens, piece by piece.
# Run once on a spare GPU server (never one that is training) after making a new GPU image:
#   record-gpu-warm-list.sh gpu-<commit>      then put that name in vision-gpu-boot.sh
TAG=${1:?image tag, e.g. gpu-9a37229}
systemctl stop vision-idle.timer
docker stop -t 2 training-worker >/dev/null; sync; echo 3 > /proc/sys/vm/drop_caches; docker start training-worker >/dev/null; sleep 5
cat > /tmp/g.py <<'GG'
import numpy as np, cv2, os, random
random.seed(1); np.random.seed(1)
for s,n in (('train',24),('val',6)):
    os.makedirs(f'/tmp/wl/src/images/{s}'); os.makedirs(f'/tmp/wl/src/labels/{s}')
    for i in range(n):
        im=cv2.resize(np.random.randint(60,200,(48,64,3),np.uint8),(1600,1200),interpolation=cv2.INTER_CUBIC)
        im=np.clip(im.astype(int)+np.random.randint(-12,12,im.shape),0,255).astype(np.uint8); L=[]
        for _ in range(random.randint(1,4)):
            c=random.randint(0,1); w,h=random.randint(80,260),random.randint(80,260); x,y=random.randint(0,1600-w),random.randint(0,1200-h)
            if c: cv2.rectangle(im,(x,y),(x+w,y+h),(20,20,220),-1)
            else: cv2.ellipse(im,(x+w//2,y+h//2),(w//2,h//2),0,0,360,(220,220,20),-1)
            L.append(f'{c} {(x+w/2)/1600} {(y+h/2)/1200} {w/1600} {h/1200}')
        cv2.imwrite(f'/tmp/wl/src/images/{s}/{i}.jpg',im); open(f'/tmp/wl/src/labels/{s}/{i}.txt','w').write('\n'.join(L))
import json
open('/tmp/wl/src/data.yaml','w').write('path: /tmp/wl/src\ntrain: images/train\nval: images/val\nnc: 2\nnames:\n  - a\n  - b\n')
json.dump(dict(epochs=3,batch=8,imgsz=640,lr0=0.002,optimizer='AdamW',workers=1,data='/tmp/wl/src/data.yaml',project='/tmp/wl/runs',name='train',task='detect',model='/data/models/base/yolov8n.pt'),open('/tmp/wl/c.json','w'))
GG
docker cp /tmp/g.py training-worker:/tmp/ >/dev/null; docker exec training-worker python /tmp/g.py; docker exec training-worker sh -c 'cd /app/training-scripts && python train.py --config /tmp/wl/c.json' > /tmp/tr.log 2>&1; echo "train rc $?"
cat > /tmp/mc.py <<'PP'
import os,mmap,ctypes,glob
libc=ctypes.CDLL(None,use_errno=True); libc.mmap.restype=ctypes.c_void_p; libc.mmap.argtypes=[ctypes.c_void_p,ctypes.c_size_t]+[ctypes.c_int]*3+[ctypes.c_long]
libc.mincore.argtypes=[ctypes.c_void_p,ctypes.c_size_t,ctypes.c_void_p]; libc.munmap.argtypes=[ctypes.c_void_p,ctypes.c_size_t]
G=1<<20; out=[]; tot=0; nf=0
for root in glob.glob('/var/lib/docker/overlay2/*/diff')+['/usr/lib64','/usr/bin','/usr/sbin','/usr/lib/firmware/nvidia','/usr/libexec']:
  for d,_,fs in os.walk(root):
    for f in fs:
      p=os.path.join(d,f)
      if os.path.islink(p) or '\t' in p or '\n' in p: continue
      try: s=os.path.getsize(p); fd=os.open(p,os.O_RDONLY)
      except OSError: continue
      if not s: os.close(fd); continue
      n=(s+4095)//4096; a=libc.mmap(None,s,1,1,fd,0); v=(ctypes.c_ubyte*n)(); r=libc.mincore(a,s,v); libc.munmap(a,s); os.close(fd)
      if r: continue
      rs=[]
      for i,b in enumerate(bytes(v)):
        if b&1:
          if rs and i*4096-rs[-1][1]<=G//4: rs[-1][1]=(i+1)*4096
          else: rs.append([i*4096,(i+1)*4096])
      if rs: nf+=1
      for x,y in rs:
        for o in range(x,y,2*G): e=min(y,o+2*G); out.append((o,e-o,p)); tot+=e-o
out.sort(key=lambda r:-r[1])
open('/tmp/vision-warm.list','w').write(''.join('%d\t%d\t%s\n'%r for r in out)); print(nf,'files',len(out),'pieces',tot//G,'MB')
PP
python3 /tmp/mc.py; ls -la /tmp/vision-warm.list; gzip -c /tmp/vision-warm.list | wc -c
mkdir -p /srv/vision/data/gpu-tracking && cp /tmp/vision-warm.list /srv/vision/data/gpu-tracking/warm-$TAG.list && echo saved
