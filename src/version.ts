// Single source of truth for the running app version.
// Keep public/version.json at the SAME version when releasing:
// the in-app updater compares this value against the copy hosted
// on the owner's GitHub repo and offers the update inside the app.
export const APP_VERSION = '1.2.16';
export const VERSION_CHECK_URL =
  'https://raw.githubusercontent.com/eslamfifty40-byte/Dream-Video-AI/main/public/version.json';
