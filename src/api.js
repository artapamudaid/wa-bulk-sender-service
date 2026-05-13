import express from "express";
import { pool, getFailedCountForSender, getFailedJobs, retryFailedJob, archiveOldFailedJobs } from "./db.js";
import { getQueue, getDLQueue } from "./queue.js";
import logger from "./utils/logger.js";

const router = express.Router();

/** Middleware sederhana untuk static token */
const authMiddleware = (req, res, next) => {
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (!token) {
    logger.warn(`🔐 Unauthorized request attempted - No auth token provided from ${req.ip}`);
    return res.status(403).json({ error: "Unauthorized - Missing authorization token" });
  }
  if (token !== process.env.STATIC_TOKEN) {
    logger.warn(`🔐 Unauthorized request attempted - Invalid token from ${req.ip}`);
    return res.status(403).json({ error: "Unauthorized - Invalid token" });
  }
  next();
};

/** Tambahkan ke queue WA */
router.post("/queue", authMiddleware, async (req, res) => {
  try {
    const { apikey, sender, receiver, message } = req.body;

    // Validasi input
    const missingFields = [];
    if (!apikey) missingFields.push("apikey");
    if (!sender) missingFields.push("sender");
    if (!receiver) missingFields.push("receiver");
    if (!message) missingFields.push("message");
    
    if (missingFields.length > 0) {
      logger.warn(`❌ POST /queue: Missing required fields - [${missingFields.join(", ")}]`);
      return res.status(400).json({
        error: "Missing required fields",
        missing: missingFields,
        required: ["apikey", "sender", "receiver", "message"]
      });
    }

    // Simpan ke database
    const insertQuery = `
      INSERT INTO wa_queue (apikey, sender, receiver, message, status, created_at)
      VALUES ($1, $2, $3, $4, 'pending', NOW())
      RETURNING *;
    `;
    const result = await pool.query(insertQuery, [apikey, sender, receiver, message]);
    const jobData = result.rows[0];

    // Masukkan ke queue BullMQ
    const queue = getQueue(sender);
    await queue.add("send", jobData, {
      attempts: 1,          // retry otomatis sampai 1x
      backoff: 5000,        // delay 5 detik antar retry
      removeOnComplete: true,   // hapus dari queue setelah sukses
      removeOnFail: true        // hapus dari queue setelah fail (move ke DLQ)
    });

    logger.info(`📩 POST /queue: Job ${jobData.id} added for sender ${sender} to receiver ${receiver}`);
    res.status(201).json({ success: true, data: jobData });
  } catch (err) {
    logger.error(`❌ POST /queue failed: ${err.message}`, err);
    res.status(500).json({
      error: "Failed to queue message",
      message: err.message,
      details: process.env.NODE_ENV === "development" ? err.stack : undefined
    });
  }
});

/**
 * GET /failed - List failed jobs untuk sender
 */
router.get("/failed/:sender", authMiddleware, async (req, res) => {
  try {
    const { sender } = req.params;
    const { limit = 50, offset = 0 } = req.query;

    const failedJobs = await getFailedJobs(sender, parseInt(limit), parseInt(offset));
    const failedCount = await getFailedCountForSender(sender);

    res.json({
      success: true,
      sender,
      total: failedCount,
      count: failedJobs.length,
      limit,
      offset,
      jobs: failedJobs,
    });
  } catch (err) {
    logger.error(`❌ GET /failed/${req.params.sender} failed: ${err.message}`, err);
    res.status(500).json({
      error: "Failed to retrieve failed jobs",
      message: err.message,
      details: process.env.NODE_ENV === "development" ? err.stack : undefined
    });
  }
});

/**
 * POST /retry/:jobId - Retry a failed job
 */
router.post("/retry/:jobId", authMiddleware, async (req, res) => {
  try {
    const { jobId } = req.params;

    const jobIdNum = parseInt(jobId);
    if (isNaN(jobIdNum)) {
      logger.warn(`❌ POST /retry: Invalid jobId format - ${jobId}`);
      return res.status(400).json({
        error: "Invalid jobId format",
        message: "jobId must be a valid integer",
        received: jobId
      });
    }

    const job = await retryFailedJob(jobIdNum);

    if (!job) {
      logger.warn(`❌ POST /retry: Job not found or not failed - jobId ${jobId}`);
      return res.status(404).json({
        error: "Job not found or not in failed state",
        jobId: jobIdNum,
        message: "Job must exist and have status='failed'"
      });
    }

    // Masukkan kembali ke queue
    const queue = getQueue(job.sender);
    await queue.add("send", job, {
      attempts: 1,
      backoff: 5000,
      removeOnComplete: true,
      removeOnFail: true,
    });

    logger.info(`🔄 POST /retry: Job ${jobId} re-queued for retry (sender: ${job.sender}, receiver: ${job.receiver})`);
    res.json({ success: true, message: "Job queued for retry with 3 attempts", data: job });
  } catch (err) {
    logger.error(`❌ POST /retry/${jobId} failed: ${err.message}`, err);
    res.status(500).json({
      error: "Failed to retry job",
      jobId: parseInt(jobId),
      message: err.message,
      details: process.env.NODE_ENV === "development" ? err.stack : undefined
    });
  }
});

/**
 * DELETE /failed/:jobId - Delete a failed job
 */
router.delete("/failed/:jobId", authMiddleware, async (req, res) => {
  try {
    const { jobId } = req.params;
    const jobIdNum = parseInt(jobId);
    
    if (isNaN(jobIdNum)) {
      logger.warn(`❌ DELETE /failed: Invalid jobId format - ${jobId}`);
      return res.status(400).json({
        error: "Invalid jobId format",
        message: "jobId must be a valid integer",
        received: jobId
      });
    }

    const result = await pool.query(
      `DELETE FROM wa_queue WHERE id = $1 AND status = 'failed' RETURNING *`,
      [jobIdNum]
    );

    if (result.rows.length === 0) {
      logger.warn(`❌ DELETE /failed: Job not found or not in failed state - jobId ${jobId}`);
      return res.status(404).json({
        error: "Job not found or not in failed state",
        jobId: jobIdNum,
        message: "Job must exist and have status='failed'"
      });
    }

    const deletedJob = result.rows[0];
    logger.info(`🗑️ DELETE /failed: Job ${jobId} deleted (receiver: ${deletedJob.receiver})`);
    res.json({
      success: true,
      message: "Failed job deleted successfully",
      data: deletedJob
    });
  } catch (err) {
    logger.error(`❌ DELETE /failed/${req.params.jobId} failed: ${err.message}`, err);
    res.status(500).json({
      error: "Failed to delete job",
      jobId: parseInt(req.params.jobId),
      message: err.message,
      details: process.env.NODE_ENV === "development" ? err.stack : undefined
    });
  }
});

/**
 * POST /archive-failed/:sender - Archive old failed jobs
 */
router.post("/archive-failed/:sender", authMiddleware, async (req, res) => {
  try {
    const { sender } = req.params;
    const { days = 30 } = req.body;
    const daysNum = parseInt(days);
    
    if (isNaN(daysNum) || daysNum <= 0) {
      logger.warn(`❌ POST /archive-failed: Invalid retention days - ${days}`);
      return res.status(400).json({
        error: "Invalid retention days",
        message: "days must be a positive integer",
        received: days
      });
    }

    const deleted = await archiveOldFailedJobs(sender, daysNum);

    logger.info(`🧹 POST /archive-failed: Archived ${deleted} failed jobs for sender '${sender}' (older than ${daysNum} days)`);
    res.json({
      success: true,
      message: `Successfully archived ${deleted} failed jobs`,
      sender,
      deleted,
      criteria: `older than ${daysNum} days`,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    logger.error(`❌ POST /archive-failed/${req.params.sender} failed: ${err.message}`, err);
    res.status(500).json({
      error: "Failed to archive jobs",
      sender: req.params.sender,
      message: err.message,
      details: process.env.NODE_ENV === "development" ? err.stack : undefined
    });
  }
});

export default router;
