import dotenv from "dotenv";
dotenv.config(); // ✅ load .env duluan

import pg from "pg";
import logger from "./utils/logger.js";

const { Pool } = pg;

// ✅ Cek environment
const requiredEnvVars = ["DB_HOST", "DB_PORT", "DB_USER", "DB_PASS", "DB_NAME"];
const missingEnvVars = requiredEnvVars.filter((key) => !process.env[key]);

if (missingEnvVars.length > 0) {
  const error = `Database configuration error: Missing required environment variables: ${missingEnvVars.join(", ")}`;
  logger.error(error);
  throw new Error(error);
}

export const pool = new Pool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  // Tambahkan 👇  jika pakai postgresql
  options: '-c search_path=public'
});

pool.on("error", (err) => {
  logger.error(`Database connection error: ${err.message}`, err);
  logger.error("⚠️ This may indicate a connection pool issue or database server problem");
});

// Test connection on startup
pool.query("SELECT NOW() as current_time").catch((err) => {
  logger.error(`Failed to connect to database: ${err.message}`);
  process.exit(1);
}).then(() => {
  logger.info("✅ Database connection established successfully");
});

/** Ambil semua sender aktif */
export async function getActiveSenders() {
  const client = await pool.connect();
  try {
    const res = await client.query(`
      SELECT DISTINCT sender
      FROM wa_queue
      WHERE status = 'pending'
    `);
    return res.rows.map((r) => r.sender);
  } catch (err) {
    logger.error(`getActiveSenders(): Failed to fetch active senders - ${err.message}`, err);
    throw new Error(`Failed to get active senders: ${err.message}`);
  } finally {
    client.release();
  }
}

/** Hitung pesan pending per sender */
export async function getPendingCountForSender(sender) {
  const client = await pool.connect();
  try {
    if (!sender || typeof sender !== "string") {
      throw new Error(`Invalid sender parameter: expected non-empty string, got ${typeof sender}`);
    }
    
    const res = await client.query(
      `SELECT COUNT(*) AS count FROM wa_queue WHERE sender = $1 AND status = 'pending'`,
      [sender]
    );
    return parseInt(res.rows[0].count, 10);
  } catch (err) {
    logger.error(`getPendingCountForSender('${sender}'): ${err.message}`, err);
    throw new Error(`Failed to get pending count for sender '${sender}': ${err.message}`);
  } finally {
    client.release();
  }
}

/** 
 * Dapatkan jumlah failed jobs per sender 
 */
export async function getFailedCountForSender(sender) {
  const client = await pool.connect();
  try {
    if (!sender || typeof sender !== "string") {
      throw new Error(`Invalid sender parameter: expected non-empty string, got ${typeof sender}`);
    }
    
    const res = await client.query(
      `SELECT COUNT(*) AS count FROM wa_queue WHERE sender = $1 AND status = 'failed'`,
      [sender]
    );
    return parseInt(res.rows[0].count, 10);
  } catch (err) {
    logger.error(`getFailedCountForSender('${sender}'): ${err.message}`, err);
    throw new Error(`Failed to get failed count for sender '${sender}': ${err.message}`);
  } finally {
    client.release();
  }
}

/**
 * Get detailed failed jobs untuk monitoring/dashboard
 */
export async function getFailedJobs(sender, limit = 50, offset = 0) {
  const client = await pool.connect();
  try {
    if (!sender || typeof sender !== "string") {
      throw new Error(`Invalid sender parameter: expected non-empty string, got ${typeof sender}`);
    }
    if (limit < 1 || limit > 1000) {
      logger.warn(`getFailedJobs: limit ${limit} is out of range [1-1000], using default 50`);
      limit = 50;
    }
    if (offset < 0) {
      logger.warn(`getFailedJobs: offset ${offset} is negative, using 0`);
      offset = 0;
    }
    
    const res = await client.query(`
      SELECT id, sender, receiver, message, error_msg, created_at, updated_at
      FROM wa_queue 
      WHERE sender = $1 AND status = 'failed'
      ORDER BY updated_at DESC
      LIMIT $2 OFFSET $3
    `, [sender, limit, offset]);
    return res.rows;
  } catch (err) {
    logger.error(`getFailedJobs('${sender}', ${limit}, ${offset}): ${err.message}`, err);
    throw new Error(`Failed to get failed jobs for sender '${sender}': ${err.message}`);
  } finally {
    client.release();
  }
}

/**
 * Retry failed job (set status kembali ke pending)
 */
export async function retryFailedJob(jobId) {
  const client = await pool.connect();
  try {
    if (!Number.isInteger(jobId) || jobId <= 0) {
      throw new Error(`Invalid jobId: expected positive integer, got ${jobId}`);
    }
    
    const res = await client.query(`
      UPDATE wa_queue 
      SET status = 'pending', error_msg = NULL, updated_at = NOW()
      WHERE id = $1 AND status = 'failed'
      RETURNING *
    `, [jobId]);
    
    if (!res.rows[0]) {
      logger.warn(`retryFailedJob(${jobId}): Job not found or not in failed state`);
      return null;
    }
    
    return res.rows[0];
  } catch (err) {
    logger.error(`retryFailedJob(${jobId}): ${err.message}`, err);
    throw new Error(`Failed to retry job ${jobId}: ${err.message}`);
  } finally {
    client.release();
  }
}

/**
 * Archive/delete old failed jobs (lebih dari X hari)
 */
export async function archiveOldFailedJobs(sender, retentionDays = 30) {
  const client = await pool.connect();
  try {
    if (!sender || typeof sender !== "string") {
      throw new Error(`Invalid sender parameter: expected non-empty string, got ${typeof sender}`);
    }
    if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
      throw new Error(`Invalid retentionDays: expected positive integer, got ${retentionDays}`);
    }
    
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);
    
    const res = await client.query(`
      DELETE FROM wa_queue 
      WHERE sender = $1 AND status = 'failed' AND updated_at < $2
      RETURNING id
    `, [sender, cutoffDate]);
    
    logger.info(`archiveOldFailedJobs('${sender}', ${retentionDays}): Deleted ${res.rowCount} jobs (before ${cutoffDate.toISOString()})`);
    return res.rowCount;
  } catch (err) {
    logger.error(`archiveOldFailedJobs('${sender}', ${retentionDays}): ${err.message}`, err);
    throw new Error(`Failed to archive old jobs for sender '${sender}': ${err.message}`);
  } finally {
    client.release();
  }
}
