export const PLATFORM_NAME = 'WindFreeRoomAC';
export const PLUGIN_NAME = '@heschong/homebridge-windfree-roomac';

export const ST_TOKEN_URL = 'https://auth-global.api.smartthings.com/oauth/token';
export const ST_API_BASE = 'https://api.smartthings.com/v1';

// SmartThings API access requires a paid Developer Plan (since Dec 15, 2026), which includes
// 100,000 cloud API calls per month, shared by every API app on the account.
export const ST_MONTHLY_API_QUOTA = 100_000;
// Warn at startup if polling alone would use more than this share of the monthly quota
export const POLL_QUOTA_WARN_FRACTION = 0.75;
export const DEFAULT_POLL_INTERVAL_S = 60;

// Token refresh buffer: re-exchange 5 minutes before expiry
export const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
