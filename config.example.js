// config.js — Frontend configuration
//
// SETUP:
//   1. Copy this file to config.js  (same directory as index.html)
//   2. Fill in your Cloudflare Tunnel URL below
//   3. config.js is gitignored — never commit it to version control
//
// This file is NOT a secret — the API_URL is a public HTTPS endpoint.
// The only reason it is gitignored is to keep deployment-specific values
// out of version control (each deployment has its own URL).

window.BAMBU_CONFIG = {
  // Public HTTPS URL of the queue API server (your Cloudflare Tunnel URL).
  // Must NOT end with a trailing slash.
  API_URL: 'https://YOUR_CLOUDFLARE_TUNNEL_URL',
};
