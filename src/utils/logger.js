const timestamp = () => new Date().toISOString();

export default {
  info: (...args) => console.log(`[INFO] [${timestamp()}]`, ...args),
  warn: (...args) => console.warn(`[WARN] [${timestamp()}]`, ...args),
  error: (...args) => console.error(`[ERROR] [${timestamp()}]`, ...args),
  debug: (...args) => process.env.DEBUG && console.log(`[DEBUG] [${timestamp()}]`, ...args),
};