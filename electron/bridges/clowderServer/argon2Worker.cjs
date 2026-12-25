"use strict";

/**
 * Fork (clowder server): one Argon2id derivation in a worker thread, so the
 * main process keeps answering IPC and running timers (B3 review 3.1).
 * @noble/hashes' async variant only yields to microtasks, which in the main
 * process froze it for seconds.
 *
 * Gets { message, nonce, secret?, associatedData?, t, m, p, dkLen } (the
 * byte arrays transferred, not copied), answers { seed } (transferred) or
 * { error }, and wipes the inputs. The thread then ends.
 */

const { parentPort } = require("node:worker_threads");

parentPort.once("message", async (job) => {
  const inputs = [job.message, job.nonce, job.secret, job.associatedData].filter(Boolean);
  try {
    const { argon2id } = await import("@noble/hashes/argon2.js");
    const seed = argon2id(job.message, job.nonce, {
      t: job.t,
      m: job.m,
      p: job.p,
      dkLen: job.dkLen,
      ...(job.secret ? { key: job.secret } : {}),
      ...(job.associatedData ? { personalization: job.associatedData } : {}),
    });
    // Wiped before the seed leaves: main ends the thread on the answer.
    for (const b of inputs) b.fill(0);
    parentPort.postMessage({ seed }, [seed.buffer]);
  } catch (err) {
    for (const b of inputs) b.fill(0);
    parentPort.postMessage({ error: String(err?.message || err) });
  }
});
