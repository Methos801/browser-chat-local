/** Current native Work capture accepts the same per-document bytes as Chat. Older parser pins retain their own limits. */
export const WORK_CAPTURE_MAX_BYTES = 25 * 1024 * 1024;
export const WORK_CAPTURE_SIZE_LABEL = (WORK_CAPTURE_MAX_BYTES / (1024 * 1024)) + " MiB";
