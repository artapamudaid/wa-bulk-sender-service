import express from "express";
import rateLimit from "express-rate-limit";
import RedisStore from "rate-limit-redis";
import Redis from "ioredis";
import compression from "compression";
import helmet from "helmet";
import { startScheduler } from "./scheduler.js";
import logger from "./utils/logger.js";
import apiRouter from "./api.js";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

const redisClient = new Redis({
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: process.env.REDIS_PORT || 6379,
  password: process.env.REDIS_PASS || undefined,
  db: process.env.REDIS_DB || 0,
  retryStrategy: (times) => Math.min(times * 50, 2000),
});

// Redis connection handlers
redisClient.on("connect", () => {
  logger.info(`✅ Redis connected (${process.env.REDIS_HOST}:${process.env.REDIS_PORT})`);
});

redisClient.on("error", (err) => {
  logger.error(`❌ Redis connection error: ${err.message}`);
});

redisClient.on("reconnecting", () => {
  logger.warn(`🔄 Redis reconnecting...`);
});

// Security & basic middlewares
app.use(helmet());
app.use(compression());
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// Request logging middleware
app.use((req, res, next) => {
  const startTime = Date.now();
  res.on("finish", () => {
    const duration = Date.now() - startTime;
    logger.debug?.(`${req.method} ${req.path} ${res.statusCode} ${duration}ms`);
  });
  next();
});

// Global limiter (untuk semua route KECUALI /api/queue)
const globalLimiter = rateLimit({
  store: new RedisStore({
    sendCommand: (...args) => redisClient.call(...args),
  }),
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    status: 429,
    error: "Rate limit exceeded - maximum 1000 requests per 15 minutes",
  },
  handler: (req, res) => {
    logger.warn(`⚠️ Rate limit exceeded from IP: ${req.ip}`);
    res.status(429).json({
      error: "Rate limit exceeded",
      retryAfter: req.rateLimit.resetTime,
      limit: req.rateLimit.limit,
      current: req.rateLimit.current,
    });
  },
});

// Queue limiter (lebih longgar & dimaksimalkan)
const queueLimiter = rateLimit({
  store: new RedisStore({
    sendCommand: (...args) => redisClient.call(...args),
  }),
  windowMs: 1000,
  max: 500,
  message: "Rate limit exceeded - maximum 500 queue requests per second",
  handler: (req, res) => {
    logger.warn(`⚠️ Queue rate limit exceeded from IP: ${req.ip}`);
    res.status(429).json({
      error: "Queue rate limit exceeded",
      message: "Maximum 50 requests per second",
      retryAfter: Math.ceil(req.rateLimit.resetTime / 1000),
    });
  },
});

// CARA BENAR:
// 1️⃣ /api/queue → HANYA kena queueLimiter
app.use("/api/queue", queueLimiter);

// 2️⃣ Semua route API lainnya
app.use("/api", apiRouter);

// 3️⃣ Route Home
app.get("/", (req, res) => {
  res.json({
    status: "ok",
    message: "✅ WA Bulk Sender Service is running",
    version: "1.2.1",
    timestamp: new Date().toISOString(),
  });
});

// 4️⃣ Health check endpoint
app.get("/health", (req, res) => {
  res.json({
    status: "healthy",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    redis: redisClient.status,
  });
});

// 5️⃣ Admin dashboard
app.get("/admin/queues", (req, res) => {
  res.json({
    message: "📊 BullBoard dashboard endpoint",
    status: "coming soon",
  });
});

// 5️⃣ Global limiter → dipasang paling akhir
app.use(globalLimiter);

// 6️⃣ 404 handler
app.use((req, res) => {
  res.status(404).json({
    error: "Not Found",
    path: req.path,
    method: req.method,
    message: `Endpoint ${req.method} ${req.path} does not exist`,
    availableEndpoints: {
      home: "GET /",
      health: "GET /health",
      queue: "POST /api/queue",
      failed: "GET /api/failed/:sender",
      retry: "POST /api/retry/:jobId",
      delete: "DELETE /api/failed/:jobId",
      archive: "POST /api/archive-failed/:sender",
    },
  });
});

// 7️⃣ Global error handler
app.use((err, req, res, next) => {
  logger.error(`💥 Unhandled error: ${err.message}`, err);
  res.status(err.status || 500).json({
    error: "Internal Server Error",
    message: err.message,
    timestamp: new Date().toISOString(),
    details: process.env.NODE_ENV === "development" ? err.stack : undefined,
  });
});

// Start server
const server = app.listen(PORT, async () => {
  logger.info(`🚀 Server started successfully at http://localhost:${PORT}`);
  logger.info(`📊 Available endpoints:`);
  logger.info(`   - Home: GET http://localhost:${PORT}/`);
  logger.info(`   - Health: GET http://localhost:${PORT}/health`);
  logger.info(`   - API: http://localhost:${PORT}/api`);
  logger.info(`   - Admin: http://localhost:${PORT}/admin/queues`);
  
  try {
    await startScheduler();
    logger.info(`✅ Scheduler started successfully`);
  } catch (err) {
    logger.error(`❌ Failed to start scheduler: ${err.message}`, err);
    process.exit(1);
  }
});

// Graceful shutdown
process.on("SIGTERM", () => {
  logger.info(`⚠️ SIGTERM signal received: closing HTTP server`);
  server.close(() => {
    logger.info(`✅ HTTP server closed`);
    redisClient.disconnect();
    logger.info(`✅ Redis connection closed`);
    process.exit(0);
  });
});

process.on("SIGINT", () => {
  logger.info(`⚠️ SIGINT signal received: closing HTTP server`);
  server.close(() => {
    logger.info(`✅ HTTP server closed`);
    redisClient.disconnect();
    logger.info(`✅ Redis connection closed`);
    process.exit(0);
  });
});

// Handle uncaught exceptions
process.on("uncaughtException", (err) => {
  logger.error(`🔴 CRITICAL - Uncaught Exception: ${err.message}`, err);
  process.exit(1);
});

// Handle unhandled promise rejections
process.on("unhandledRejection", (reason, promise) => {
  logger.error(`🔴 CRITICAL - Unhandled Rejection at ${promise}: ${reason}`);
  process.exit(1);
});
