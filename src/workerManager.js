import { Worker } from "bullmq";
import { pool } from "./db.js";
import axios from "axios";
import { redisConnection } from "./redis.js";
import logger from "./utils/logger.js";
import { cleanupOldFailedJobs } from "./queue.js";

const activeWorkers = new Map();

if (!process.env.PRIMARY_API) {
  throw new Error("Critical configuration error: PRIMARY_API environment variable not set");
}

const apiTimeout = parseInt(process.env.API_TIMEOUT) || 3000;
const primaryApi = process.env.PRIMARY_API;

/**
 * Fungsi untuk mulai worker per-sender (fire-and-forget)
 */
export function startWorker(sender) {
  if (!sender || typeof sender !== "string") {
    logger.error(`startWorker: Invalid sender parameter - ${typeof sender}`);
    return;
  }

  if (activeWorkers.has(sender)) {
    logger.warn(`startWorker('${sender}'): Worker already active for this sender`);
    return;
  }

  const worker = new Worker(
    sender,
    async (job) => {
      const { id, receiver, apikey, message } = job.data;

      if (!id || !receiver || !apikey || !message) {
        throw new Error(`Invalid job data: missing required fields`);
      }

      // Fire and forget — langsung return, response di-handle async
      sendAndForget(id, sender, receiver, apikey, message);

      return { id, receiver, status: "fired" };
    },
    {  
      connection: redisConnection,
      concurrency: parseInt(process.env.WORKER_CONCURRENCY) || 10,
      maxStalledCount: 0,
      visibilityWindow: 60000,
    }
  );

  worker.on("completed", (job) => {
    logger.info(`🚀 [${sender}] Job ${job.id}: fired to ${job.data.receiver}`);
  });

  worker.on("failed", async (job, err) => {
    logger.error(`💥 [${sender}] Job ${job.id}: ${err.message}`);
    try {
      await pool.query(
        `UPDATE wa_queue SET status = 'failed', error_msg = $2, updated_at = NOW() WHERE id = $1`,
        [job.data.id, err.message]
      );
    } catch (updateErr) {
      logger.error(`[${sender}] Failed to update job status: ${updateErr.message}`);
    }
  });

  worker.on("error", (err) => {
    logger.error(`🔴 [${sender}] Worker error: ${err.message}`, err);
  });

  activeWorkers.set(sender, worker);
  logger.info(`🚀 [${sender}] Worker started (fire-and-forget)`);
  
  // Interval: report pending count setiap 30 detik
  const reportInterval = setInterval(async () => {
    try {
      const res = await pool.query(
        `SELECT COUNT(*) AS count FROM wa_queue WHERE sender = $1 AND status = 'pending'`,
        [sender]
      );
      const pending = parseInt(res.rows[0].count, 10);
      if (pending > 0) {
        logger.info(`📊 [${sender}] Pending: ${pending} messages remaining`);
      }
    } catch (err) {
      logger.warn(`[${sender}] Could not fetch pending count: ${err.message}`);
    }
  }, 30000);
  
  // Cleanup DLQ setiap 6 jam
  const cleanupInterval = setInterval(async () => {
    try {
      const cleaned = await cleanupOldFailedJobs(sender, 7);
      if (cleaned > 0) {
        logger.info(`🧹 [${sender}] DLQ cleanup: ${cleaned} old jobs removed`);
      }
    } catch (err) {
      logger.error(`❌ [${sender}] DLQ cleanup failed: ${err.message}`, err);
    }
  }, 6 * 60 * 60 * 1000);

  if (!worker.cleanupIntervals) {
    worker.cleanupIntervals = [];
  }
  worker.cleanupIntervals.push(cleanupInterval, reportInterval);
}

/**
 * Fire and forget: kirim HTTP request tanpa await.
 * Status DB di-update asynchronously via callback.
 */
function sendAndForget(id, sender, receiver, apikey, message) {
  const params = { api_key: apikey, sender, number: receiver, message };
  const url = `${primaryApi}?${new URLSearchParams(params).toString()}`;
  
  axios.get(primaryApi, {
    params,
    timeout: apiTimeout,
  }).then(async (res) => {
    try {
      await pool.query(
        `UPDATE wa_queue SET status = 'sent', updated_at = NOW() WHERE id = $1`,
        [id]
      );
      logger.info(`✅ [${sender}] Job ${id}: Sent to ${receiver}`);
    } catch (dbErr) {
      logger.error(`[${sender}] Job ${id}: DB update failed after send: ${dbErr.message}`);
    }
  }).catch(async (err) => {
    try {
      const status = err.response?.status || err.code;
      const body = err.response?.data ? JSON.stringify(err.response.data) : '';
      const errorMsg = status === 400
        ? `HTTP 400 (Bad Request) — body: ${body}`
        : `${status}: ${err.message}`;
      await pool.query(
        `UPDATE wa_queue SET status = 'failed', error_msg = $2, updated_at = NOW() WHERE id = $1`,
        [id, errorMsg]
      );
      logger.error(`❌ [${sender}] Job ${id}: Failed to ${receiver} — ${errorMsg}`);
      logger.error(`🔗 [${sender}] Failed URL: ${url}`);
    } catch (dbErr) {
      logger.error(`[${sender}] Job ${id}: DB update failed after error: ${dbErr.message}`);
    }
  });
}

/**
 * Ambil daftar worker aktif
 */
export function getActiveWorkers() {
  return Array.from(activeWorkers.keys());
}
