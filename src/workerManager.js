import { Worker } from "bullmq";
import { pool, getPendingCountForSender } from "./db.js";
import axios from "axios";
import CircuitBreaker from "opossum";
import { redisConnection } from "./redis.js";
import logger from "./utils/logger.js";
import { getDLQueue, cleanupOldFailedJobs } from "./queue.js";

const activeWorkers = new Map();

/**
 * Circuit breaker setup
 */
const breakerOptions = {
  timeout: parseInt(process.env.API_TIMEOUT) || 5000,           // timeout per request
  errorThresholdPercentage: 50,                                  // buka circuit jika 50% request gagal
  resetTimeout: parseInt(process.env.CIRCUIT_RESET_TIMEOUT) || 10000, // tunggu 10 detik sebelum mencoba lagi
};

if (!process.env.PRIMARY_API) {
  throw new Error("Critical configuration error: PRIMARY_API environment variable not set");
}

// Fungsi utama untuk mengirim WA
const sendFn = async ({ apikey, sender, receiver, message }) => {
  try {
    const res = await axios.get(process.env.PRIMARY_API, {
      params: {
        api_key: apikey,
        sender,
        number: receiver,
        message,
      },
      timeout: breakerOptions.timeout,
    });
    return res.data;
  } catch (err) {
    const errorDetails = {
      message: err.message,
      code: err.code,
      status: err.response?.status,
      url: process.env.PRIMARY_API,
    };
    throw new Error(`API call failed: ${JSON.stringify(errorDetails)}`);
  }
};

// Bungkus dengan CircuitBreaker
const breaker = new CircuitBreaker(sendFn, breakerOptions);

breaker.on("open", () => {
  logger.warn(`⚠️ Circuit breaker OPENED - API errors detected. Threshold: ${breakerOptions.errorThresholdPercentage}%, Timeout: ${breakerOptions.resetTimeout}ms`);
});

breaker.on("halfOpen", () => {
  logger.info(`🔁 Circuit breaker HALF-OPEN - Testing API connection after ${breakerOptions.resetTimeout}ms wait`);
});

breaker.on("close", () => {
  logger.info(`✅ Circuit breaker CLOSED - API is healthy, resuming normal operations`);
});

/**
 * Fungsi untuk mulai worker per-sender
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

      try {
        if (!id || !receiver || !apikey || !message) {
          throw new Error(`Invalid job data: missing required fields (id: ${!!id}, receiver: ${!!receiver}, apikey: ${!!apikey}, message: ${!!message})`);
        }

        logger.info(`📤 [${sender}] Job ${id}: Sending message to ${receiver}...`);

        // kirim pesan via API
        const result = await breaker.fire({ apikey, sender, receiver, message });

        // update status ke sent
        await pool.query(
          `UPDATE wa_queue SET status = 'sent', updated_at = NOW() WHERE id = $1`,
          [id]
        );

        logger.info(`✅ [${sender}] Job ${id}: Successfully sent to ${receiver}`);

        // cek sisa pesan pending
        try {
          const pendingCount = await getPendingCountForSender(sender);
          logger.info(`📊 [${sender}] Queue status: ${pendingCount} messages remaining`);
        } catch (countErr) {
          logger.warn(`[${sender}] Could not fetch pending count: ${countErr.message}`);
        }

        return result;
      } catch (err) {
        logger.error(`❌ [${sender}] Job ${id}: Failed to send to ${receiver} - ${err.message}`);

        // update status ke failed
        try {
          await pool.query(
            `UPDATE wa_queue SET status = 'failed', error_msg = $2, updated_at = NOW() WHERE id = $1`,
            [id, err.message]
          );
        } catch (updateErr) {
          logger.error(`[${sender}] Job ${id}: Failed to update job status in database: ${updateErr.message}`);
        }

        throw err;
      }
    },
    {  
      connection: redisConnection,
      concurrency: parseInt(process.env.WORKER_CONCURRENCY) || 50,  // parallel jobs per sender
      maxStalledCount: 2,   // max ulang job yang stuck
      visibilityWindow: 30000,  // 30s visibility window
    }
  );

  worker.on("completed", (job) => {
    logger.info(`🎉 [${sender}] Job ${job.id} completed successfully`);
  });

  /**
   * Handle failed jobs → move ke dead-letter queue
   */
  worker.on("failed", async (job, err) => {
    logger.error(`💥 [${sender}] Job ${job.id} FAILED: ${job.attemptsMade} attempts made. Error: ${err.message}`);
    
    try {
      const dlQueue = getDLQueue(sender);
      
      // Buat job baru di DLQ dengan info error lengkap
      await dlQueue.add("failed-job", {
        originalJobId: job.id,
        jobData: job.data,
        error: err.message,
        errorStack: err.stack,
        attempts: job.attemptsMade,
        maxAttempts: job.opts.attempts,
        failedAt: new Date().toISOString(),
        sender,
      }, {
        removeOnComplete: false, // Keep untuk audit trail
      });
      
      logger.info(`📍 [${sender}] Job ${job.id} moved to dead-letter queue (DLQ) after ${job.attemptsMade} failed attempts`);
    } catch (dlErr) {
      logger.error(`❌ [${sender}] Critical: Failed to move job ${job.id} to DLQ - ${dlErr.message}`, dlErr);
    }
  });

  worker.on("error", (err) => {
    logger.error(`🔴 [${sender}] Worker error: ${err.message}`, err);
  });

  activeWorkers.set(sender, worker);
  logger.info(`🚀 [${sender}] Worker started - monitoring for pending messages`);
  
  // Start cleanup interval untuk DLQ (setiap 6 jam)
  const cleanupInterval = setInterval(async () => {
    try {
      logger.info(`🧹 [${sender}] Starting DLQ cleanup - removing jobs older than 7 days`);
      const cleaned = await cleanupOldFailedJobs(sender, 7); // Hapus job > 7 hari
      if (cleaned > 0) {
        logger.info(`🧹 [${sender}] DLQ cleanup completed - ${cleaned} old jobs removed`);
      }
    } catch (err) {
      logger.error(`❌ [${sender}] DLQ cleanup failed: ${err.message}`, err);
    }
  }, 6 * 60 * 60 * 1000); // 6 jam

  // Store cleanup interval reference for potential cleanup
  if (!worker.cleanupIntervals) {
    worker.cleanupIntervals = [];
  }
  worker.cleanupIntervals.push(cleanupInterval);
}

/**
 * Ambil daftar worker aktif
 */
export function getActiveWorkers() {
  return Array.from(activeWorkers.keys());
}
