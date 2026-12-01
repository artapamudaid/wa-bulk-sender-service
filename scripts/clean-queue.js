import "dotenv/config";
import { Queue } from "bullmq";
import { redisConnection } from "../src/redis.js";

const DEFAULT_STATES = ["completed", "failed", "active", "wait", "delayed", "paused"];
const CLEAN_BATCH_SIZE = 1000;

function printHelp() {
  console.log(`
Penggunaan:
  node scripts/clean-queue.js [opsi]

Opsi:
  --sender <nama>       Target queue untuk sender tertentu (dan <nama>-dlq)
  --all                 Target semua queue BullMQ yang ada di Redis
  --mode <clean|obliterate>
                        clean      : hapus job di dalam queue (default)
                        obliterate : hapus total queue beserta semua key Redis-nya
  --states <a,b,c>      State job yang dibersihkan pada mode clean
                        (default: ${DEFAULT_STATES.join(",")})
  --dry-run             Lihat daftar queue dan jumlah job tanpa menghapus
  -h, --help            Tampilkan bantuan ini

Contoh:
  node scripts/clean-queue.js --all --dry-run
  node scripts/clean-queue.js --sender 628123456789 --mode clean
  node scripts/clean-queue.js --sender 628123456789 --mode obliterate
  node scripts/clean-queue.js --all --mode clean --states completed,failed,active
`);
}

function parseArgs(argv) {
  const opts = {
    sender: null,
    all: false,
    mode: "clean",
    states: [...DEFAULT_STATES],
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--all") {
      opts.all = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--sender" && argv[i + 1]) {
      opts.sender = argv[++i];
    } else if (arg === "--mode" && argv[i + 1]) {
      opts.mode = argv[++i];
    } else if (arg === "--states" && argv[i + 1]) {
      opts.states = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (!arg.startsWith("-") && !opts.sender) {
      opts.sender = arg;
    } else {
      throw new Error(`Argumen tidak dikenal atau tidak lengkap: ${arg}`);
    }
  }

  if (!["clean", "obliterate"].includes(opts.mode)) {
    throw new Error(`Mode tidak valid: '${opts.mode}'. Gunakan 'clean' atau 'obliterate'.`);
  }

  return opts;
}

/**
 * Scan semua nama queue BullMQ di Redis berdasarkan key prefix `bull:<name>:*`
 */
async function discoverQueueNames(redis) {
  const names = new Set();
  let cursor = "0";

  do {
    const [nextCursor, keys] = await redis.scan(cursor, "MATCH", "bull:*", "COUNT", 500);
    cursor = nextCursor;

    for (const key of keys) {
      // Format key BullMQ: bull:<queueName>:<suffix>
      const parts = key.split(":");
      if (parts.length >= 3 && parts[1]) {
        names.add(parts[1]);
      }
    }
  } while (cursor !== "0");

  return Array.from(names).sort();
}

async function cleanQueueJobs(queue, states) {
  let totalRemoved = 0;

  for (const state of states) {
    let removedInState = 0;
    while (true) {
      const removed = await queue.clean(0, CLEAN_BATCH_SIZE, state);
      removedInState += removed.length;
      if (removed.length < CLEAN_BATCH_SIZE) break;
    }
    if (removedInState > 0) {
      console.log(`   - ${state}: ${removedInState} job dihapus`);
      totalRemoved += removedInState;
    }
  }

  return totalRemoved;
}

async function deleteResidualKeys(redis, queueName) {
  const pattern = `bull:${queueName}:*`;
  let cursor = "0";
  let deleted = 0;

  do {
    const [nextCursor, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 500);
    cursor = nextCursor;
    if (keys.length > 0) {
      deleted += await redis.del(...keys);
    }
  } while (cursor !== "0");

  return deleted;
}

async function processQueue(queueName, opts) {
  const queue = new Queue(queueName, { connection: redisConnection });

  try {
    const counts = await queue.getJobCounts(...DEFAULT_STATES);
    const totalJobs = Object.values(counts).reduce((sum, n) => sum + n, 0);

    console.log(`\n📦 Queue: ${queueName}`);
    console.log(
      `   Counts -> wait:${counts.wait || 0}, active:${counts.active || 0}, delayed:${counts.delayed || 0}, completed:${counts.completed || 0}, failed:${counts.failed || 0}, paused:${counts.paused || 0}`
    );

    if (opts.dryRun) {
      console.log(`   [dry-run] Tidak ada perubahan dilakukan (total job: ${totalJobs}).`);
      return;
    }

    if (opts.mode === "obliterate") {
      await queue.obliterate({ force: true });
      const residual = await deleteResidualKeys(redisConnection, queueName);
      console.log(`   ✅ Queue dihapus total (obliterated)${residual > 0 ? ` + ${residual} residual key` : ""}.`);
      return;
    }

    const removed = await cleanQueueJobs(queue, opts.states);
    if (removed === 0) {
      console.log("   ℹ️ Tidak ada job yang perlu dibersihkan.");
    } else {
      console.log(`   ✅ Total ${removed} job berhasil dibersihkan.`);
    }
  } finally {
    await queue.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    return;
  }

  const discovered = await discoverQueueNames(redisConnection);

  if (!opts.sender && !opts.all) {
    console.log("Daftar queue BullMQ yang ditemukan di Redis:");
    if (discovered.length === 0) {
      console.log("  (kosong - tidak ada key bull:*)");
    } else {
      for (const name of discovered) {
        console.log(`  - ${name}`);
      }
    }
    console.log("\nJalankan dengan --sender <nama> atau --all. Gunakan --help untuk opsi lengkap.");
    return;
  }

  let targets = [];
  if (opts.all) {
    targets = discovered;
  } else {
    targets = [opts.sender];
    const dlqName = `${opts.sender}-dlq`;
    if (discovered.includes(dlqName)) {
      targets.push(dlqName);
    }
  }

  if (targets.length === 0) {
    console.log("ℹ️ Tidak ada queue yang ditemukan untuk diproses.");
    return;
  }

  for (const queueName of targets) {
    await processQueue(queueName, opts);
  }
}

main()
  .catch((err) => {
    console.error(`❌ Error: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await redisConnection.quit().catch(() => {});
  });
