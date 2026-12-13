/** Harness self-test: a minimal DIMO client (not the real Auth.gs/Dimo.gs). */
const SIM_ = {
  CLIENT_ID: '0x1111111111111111111111111111111111111111',
  DOMAIN: 'http://localhost:3000',
  NFT: '0xbA5738a18d83D41847dfFbDC6101d37C69c9B0cF',
  TELEMETRY: 'https://telemetry-api.dimo.zone/query',
};

function jsonFetch_(url, opts) {
  const r = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, opts));
  let body = null;
  try { body = JSON.parse(r.getContentText()); } catch (e) { body = r.getContentText(); }
  return { code: r.getResponseCode(), body: body };
}

function devJwt() {
  const g = jsonFetch_('https://auth.dimo.zone/auth/web3/generate_challenge', {
    method: 'post',
    payload: { client_id: SIM_.CLIENT_ID, domain: SIM_.DOMAIN, scope: 'openid email', response_type: 'code', address: SIM_.CLIENT_ID },
  });
  if (g.code !== 200) throw new Error('challenge ' + g.code + ' ' + JSON.stringify(g.body));
  const form = [
    'client_id=' + encodeURIComponent(SIM_.CLIENT_ID), 'domain=' + encodeURIComponent(SIM_.DOMAIN),
    'state=' + encodeURIComponent(g.body.state), 'signature=0x' + new Array(66).join('ab'), 'grant_type=authorization_code',
  ].join('&');
  const s = jsonFetch_('https://auth.dimo.zone/auth/web3/submit_challenge', {
    method: 'post', contentType: 'application/x-www-form-urlencoded', payload: form,
  });
  if (s.code !== 200) throw new Error('submit ' + s.code + ' ' + JSON.stringify(s.body));
  return s.body.access_token;
}

function exchange(tokenId, privileges) {
  return jsonFetch_('https://token-exchange-api.dimo.zone/v1/tokens/exchange', {
    method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + devJwt() },
    payload: JSON.stringify({ nftContractAddress: SIM_.NFT, privileges: privileges || [1], tokenId: tokenId }),
  });
}

function vehicleJwt(tokenId) {
  const x = exchange(tokenId);
  if (x.code !== 200) throw new Error('exchange ' + x.code);
  return x.body.token;
}

function gqlWith(jwt, query, variables) {
  return jsonFetch_(SIM_.TELEMETRY, {
    method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + jwt },
    payload: JSON.stringify({ query: query, variables: variables || {} }),
  });
}
function gql(tokenId, query, variables) { return gqlWith(vehicleJwt(tokenId), query, variables); }

function identity(tokenId) {
  return jsonFetch_('https://identity-api.dimo.zone/query', {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ query: '{ vehicle(tokenId: ' + tokenId + ') { definition { make model year } sacds(first: 100) { nodes { grantee permissions } } } }' }),
  });
}

/** Throws on >= 400 (no muteHttpExceptions), like code that forgets to mute. */
function strictTelemetry(tokenId) {
  return UrlFetchApp.fetch(SIM_.TELEMETRY, {
    method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + vehicleJwt(tokenId) },
    payload: JSON.stringify({ query: '{ availableSignals(tokenId: ' + tokenId + ') }' }),
  }).getResponseCode();
}

function commandAttempt() {
  return jsonFetch_('https://devices-api.dimo.zone/v1/vehicle/1001/commands/doors/unlock', { method: 'post', payload: '{}', contentType: 'application/json' }).code;
}
