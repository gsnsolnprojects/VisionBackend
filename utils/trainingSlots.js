/**
 * How many trainings share one GPU server, and how much room each one needs.
 *
 * Measured on our g4dn.xlarge (15 GB GPU memory, 16 GB memory, 4 processor cores) on 16 Dec 2026,
 * 100 photos: Nano at the usual settings (batch 8, 640 px) takes 2.2 GB of GPU memory, Nano batch 32
 * 4.3 GB, Small batch 16 4.5 GB, Small batch 32 7.3 GB, Small batch 8 at 1280 px 8.3 GB. Four usual
 * runs fit together; six used up the server's own memory and froze it. So: 4 slots of about 3.5 GB.
 */

/** Keep equal to SLOTS in deploy/vision-gpu-dispatch.sh */
const GPU_SLOTS = 4;

/** Slots on this computer: TRAINING_SLOTS if set (1-4), else 4 on a GPU server and 1 elsewhere */
function slotsFor(setting, onGpuServer) {
  const n = Number(setting);
  if (Number.isInteger(n) && n >= 1 && n <= GPU_SLOTS) return n;
  return onGpuServer ? GPU_SLOTS : 1;
}

/** The size letter of a run: "base-v11s" / "v8s" / "s" -> "s" */
function sizeLetter({ modelKey, modelSize }) {
  const key = /^base-v(?:5|8|11|26)([nsmlx])(?:-seg)?$/i.exec(String(modelKey || ''));
  const size = key || /([nsmlx])$/i.exec(String(modelSize || 'n'));
  return size ? size[1].toLowerCase() : null;
}

/**
 * Slots a training takes. Photo size and batch together decide its memory. What wasn't measured
 * (RF-DETR, outlines, Medium and bigger, continuing from a trained model) gets the server to itself.
 * @param {object} job - The queue job's data
 * @param {number} [slots] - Slots on this computer
 */
function trainingWeight(job = {}, slots = GPU_SLOTS) {
  const letter = sizeLetter(job);
  if (job.modelType !== 'YOLO' || job.modelId || !['n', 's'].includes(letter)) return slots;
  const hp = job.hyperparameters || {};
  const load = (Number(hp.batchSize) || 8) * ((Number(hp.imgSize) || 640) / 640) ** 2;
  let weight;
  if (letter === 'n') weight = load <= 16 ? 1 : load <= 32 ? 2 : slots;
  else weight = load <= 8 ? 1 : load <= 16 ? 2 : load <= 32 ? 3 : slots;
  return Math.min(weight, slots);
}

/** Hands out slots in the order asked, so a heavy training is never overtaken for ever */
class SlotGate {
  constructor(slots) {
    this.free = slots;
    this.waiting = [];
  }

  /** Resolves with a release function once `weight` slots are free */
  acquire(weight) {
    return new Promise((resolve) => {
      this.waiting.push({ weight, resolve });
      this.next();
    });
  }

  next() {
    while (this.waiting.length && this.waiting[0].weight <= this.free) {
      const { weight, resolve } = this.waiting.shift();
      this.free -= weight;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        this.free += weight;
        this.next();
      });
    }
  }
}

module.exports = { GPU_SLOTS, slotsFor, trainingWeight, SlotGate };
