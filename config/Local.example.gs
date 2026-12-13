/**
 * Local.example.gs: template for src/Local.gs (copy to src/Local.gs and fill in
 * your own DIMO developer client ID and vehicle token IDs).
 *
 * src/Local.gs is gitignored so your personal vehicle IDs and notes stay local
 * while `clasp push` ships them to Apps Script.
 */

const LOCAL_CONFIG = {
  // Your DIMO developer license address (0x-prefixed 40-hex Ethereum address).
  clientId: '0x0000000000000000000000000000000000000000',

  // Vehicle overrides keyed by VEHICLES[].key in src/Config.gs.
  vehicles: {
    fusion: {
      tokenId: 0, // Replace with your primary vehicle's DIMO token ID
      label: 'Primary Vehicle',
    },
    hrv: {
      tokenId: 0, // Replace with your secondary vehicle's DIMO token ID
      label: 'Secondary Vehicle',
    },
  },

  // Optional: seed LAST_DTC_TS_<tokenId> on setup() so pre-existing sticky DTCs
  // do not trigger a "new trouble code" alert email on the first run.
  seedLastDtcTs: {
    // 1001: '2026-04-15T14:20:00Z',
  },

  // Optional: vehicle-specific diagnostic context shown on the Dashboard.
  p2196Note: 'Optional vehicle-specific diagnostic context (configured in src/Local.gs).',
};
