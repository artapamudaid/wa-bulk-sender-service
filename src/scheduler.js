import { getActiveSenders } from "./db.js";
import { startWorker, getActiveWorkers } from "./workerManager.js";
import logger from "./utils/logger.js";

const checkIntervalSeconds = parseInt(process.env.CHECK_INTERVAL_SECONDS) || 10;

if (checkIntervalSeconds < 1 || checkIntervalSeconds > 300) {
  logger.warn(`⚠️ CHECK_INTERVAL_SECONDS (${checkIntervalSeconds}) is outside recommended range [1-300], using default 10s`);
}

export const startScheduler = async () => {
  logger.info(`⏳ Scheduler initialized - checking for pending senders every ${checkIntervalSeconds} second(s)`);

  let lastCheckedSendersCount = 0;
  let lastActiveWorkersCount = 0;
  let errorCount = 0;
  const maxConsecutiveErrors = 5;

  setInterval(async () => {
    try {
      const senders = await getActiveSenders();
      const active = getActiveWorkers();

      // Log periodic status updates
      if (senders.length !== lastCheckedSendersCount || active.length !== lastActiveWorkersCount) {
        logger.info(`📊 Scheduler status - Pending senders: ${senders.length}, Active workers: ${active.length}`);
        lastCheckedSendersCount = senders.length;
        lastActiveWorkersCount = active.length;
      }

      // Start workers for new senders
      let newWorkersStarted = 0;
      for (const sender of senders) {
        if (!active.includes(sender)) {
          logger.info(`✨ Scheduler: Starting new worker for sender '${sender}'`);
          startWorker(sender);
          newWorkersStarted++;
        }
      }

      if (newWorkersStarted > 0) {
        logger.info(`✅ Scheduler: ${newWorkersStarted} new worker(s) started`);
      }

      // Reset error counter on successful check
      if (errorCount > 0) {
        errorCount = 0;
        logger.info(`✅ Scheduler: Error recovery - operations resumed normally`);
      }
    } catch (err) {
      errorCount++;
      logger.error(`💥 Scheduler check failed (attempt ${errorCount}/${maxConsecutiveErrors}): ${err.message}`, err);

      if (errorCount >= maxConsecutiveErrors) {
        logger.error(`🔴 CRITICAL: Scheduler has failed ${maxConsecutiveErrors} consecutive times. Check database and Redis connections.`);
      }
    }
  }, checkIntervalSeconds * 1000);
};
