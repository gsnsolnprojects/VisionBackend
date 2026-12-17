/**
 * bcrypt on background threads. Hashing is slow on purpose (about a quarter of a second each), and
 * bcryptjs runs in plain JavaScript: on the main thread, a class signing up or in together would
 * freeze the API for everyone else. Same algorithm, same hashes.
 */
const { Worker, isMainThread, parentPort } = require('worker_threads');
const bcrypt = require('bcryptjs');

if (!isMainThread && parentPort) {
  parentPort.on('message', ({ op, args }) => {
    try {
      parentPort.postMessage({ value: op === 'hash' ? bcrypt.hashSync(...args) : bcrypt.compareSync(...args) });
    } catch (err) {
      parentPort.postMessage({ error: err.message });
    }
  });
} else {
  const THREADS = 2;
  const queue = [];
  const threads = []; // { worker, job }

  function startThread() {
    const thread = { worker: new Worker(__filename), job: null };
    thread.worker.on('message', ({ value, error }) => {
      const { job } = thread;
      thread.job = null;
      thread.worker.unref();
      if (error) job.reject(new Error(error));
      else job.resolve(value);
      next();
    });
    // 'exit' follows an 'error' too: fail that one job and let a new thread take over
    thread.worker.on('error', (err) => console.error('[passwords] thread failed:', err.message));
    thread.worker.on('exit', () => {
      threads.splice(threads.indexOf(thread), 1);
      thread.job?.reject(new Error('Password check was interrupted'));
      next();
    });
    thread.worker.unref(); // never keeps the process alive while idle
    threads.push(thread);
    return thread;
  }

  function next() {
    while (queue.length) {
      const thread = threads.find((t) => !t.job) || (threads.length < THREADS ? startThread() : null);
      if (!thread) return;
      thread.job = queue.shift();
      thread.worker.ref();
      thread.worker.postMessage({ op: thread.job.op, args: thread.job.args });
    }
  }

  const run = (op, ...args) => new Promise((resolve, reject) => {
    queue.push({ op, args, resolve, reject });
    next();
  });

  module.exports = {
    hash: (password, cost) => run('hash', String(password), cost),
    compare: (password, hash) => run('compare', String(password), String(hash)),
  };
}
