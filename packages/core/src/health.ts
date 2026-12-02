/**
 * The weekly health report (tech design 11, #201): the window it covers and the level each check flags. The
 * worker's report reads these, and the dashboard draws them as threshold lines.
 */

/** Days the report looks back over. */
export const HEALTH_REPORT_DAYS = 7;

/** A five-minute period with over 1% of app requests returning 5xx. */
export const APP_5XX_PERCENT_THRESHOLD = 1;

/** A 15-minute period with over 5% of finished jobs failing. */
export const FAILURE_RATE_PERCENT_THRESHOLD = 5;

/** A 15-minute period with p95 provider latency over 60 s. */
export const P95_LATENCY_THRESHOLD_MS = 60_000;

/** A five-minute period with a message waiting in a queue for over 5 minutes. */
export const OLDEST_MESSAGE_THRESHOLD_SECONDS = 5 * 60;
