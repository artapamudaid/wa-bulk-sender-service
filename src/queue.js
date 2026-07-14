// src/queue.js
import { Queue } from "bullmq";
import { redisConnection } from "./redis.js";
import logger from "./utils/logger.js";

const queues = new Map();
const dlQueues = new Map(); // Dead-letter queues

export function getQueue(sender) {
  if (!queues.has(sender)) {
    const limiterMax = parseInt(process.env.QUEUE_MAX_PER_MIN) || 3000;
    const opts = { 
      connection: redisConnection,
    };
    if (limiterMax > 0) {
      opts.limiter = {
        max: limiterMax,
        duration: 60000,
      };
    }
    queues.set(sender, new Queue(sender, opts));
  }
  return queues.get(sender);
}

/**
 * Get atau buat dead-letter queue untuk sender
 */
export function getDLQueue(sender) {
  const dlQueueName = `${sender}-dlq`; // Dead-letter queue name
  
  if (!dlQueues.has(dlQueueName)) {
    dlQueues.set(dlQueueName, new Queue(dlQueueName, {
      connection: redisConnection,
    }));
    logger.info(`✅ Created DLQ for sender: ${dlQueueName}`);
  }
  return dlQueues.get(dlQueueName);
}

/**
 * Cleanup old failed jobs dari DLQ (lebih dari 7 hari)
 */
export async function cleanupOldFailedJobs(sender, retentionDays = 7) {
  const dlQueue = getDLQueue(sender);
  const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
  const now = Date.now();

  try {
    const failedJobs = await dlQueue.getFailed();
    
    for (const job of failedJobs) {
      const jobAge = now - job.finishedOn;
      
      if (jobAge > retentionMs) {
        await job.remove();
        logger.info(`🗑️ Removed old DLQ job: ${job.id}`);
      }
    }
  } catch (err) {
    logger.error(`❌ Cleanup error for ${sender}:`, err);
  }
}
