// Public API address only. Cloud provider keys never belong in the front-end.
// Sync is paused by default. Set VITE_SYNC_URL to the x-data-center HTTPS endpoint.
export const SYNC_ENDPOINT = import.meta.env.VITE_SYNC_URL || '';
