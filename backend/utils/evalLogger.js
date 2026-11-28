import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EVAL_LOG_PATH = path.resolve(__dirname, '../../evaluation_results.log');

/**
 * Logs structured evaluation telemetry to both console and the consolidated evaluation_results.log file.
 * 
 * @param {string} eventName - Category or action name (e.g. "SCRAPER_NEWS_INGESTION", "CLASSIFICATION_BENCHMARK")
 * @param {object} data - Key-value metrics and telemetry data
 */
export function logEvalMetric(eventName, data = {}) {
  try {
    const timestamp = new Date().toISOString();
    const payload = {
      timestamp,
      event: eventName,
      ...data
    };

    const formattedLog = `[EVAL_TELEMETRY] [${timestamp}] [${eventName}] ${JSON.stringify(payload)}\n`;
    
    // Print to console
    console.log(`\x1b[36m[EVAL_TELEMETRY]\x1b[0m \x1b[33m[${eventName}]\x1b[0m`, data);

    // Append to evaluation_results.log
    fs.appendFileSync(EVAL_LOG_PATH, formattedLog, 'utf8');
  } catch (err) {
    console.error('[evalLogger] Failed to write evaluation metric:', err.message);
  }
}

export default { logEvalMetric };

