/* Tests for server.js's protections (release R0). Runs the REAL server.js as a
 * child process against a mock Gemini that can misbehave on demand — no key,
 * no network, no cost.        node lib/test_server.js
 */
const http = require('http');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const OK_JSON = JSON.stringify({ is_hospital_bill: true, header: {}, line_items: [{ item: 'X', total: 1 }] });
let upstreamCalls = 0, upstreamClosed = false, lastPrompt = '';
// R16: the key check (GET models/<model>) answers modelsStatus; reads of
// "slow..." images take 400 ms and record how many ran at the same time.
let modelsStatus = 200, modelsCalls = 0, active = 0, maxActive = 0;
// R31: per-model behaviour. limitFor[model] = 'day' | 'minute1s' answers 429 with that quota;
// goneModels answers 404. modelLog records which model each read went to.
const limitFor = {}, goneModels = new Set(), modelLog = []; let lastGenCfg = null;
const mock = http.createServer((req, res) => {
  const c = []; req.on('data', d => c.push(d));
  req.on('end', () => {
    if (req.method === 'GET') {
      modelsCalls++; res.writeHead(modelsStatus, { 'Content-Type': 'application/json' });
      return res.end(modelsStatus === 200 ? '{"name":"models/test"}' : '{"error":{"status":"NOT_FOUND"}}');
    }
    upstreamCalls++;
    const j = JSON.parse(Buffer.concat(c).toString());
    lastPrompt = j.contents[0].parts[0].text;
    const model = (/\/models\/([^:]+):generateContent/.exec(req.url) || [])[1] || '';
    modelLog.push(model); lastGenCfg = j.generationConfig;
    if (goneModels.has(model)) { res.writeHead(404); return res.end('{"error":{"status":"NOT_FOUND"}}'); }
    const lim = limitFor[model];
    if (lim) { res.writeHead(429); return res.end(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaId: lim === 'day' ? 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' : 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] }, ...(lim === 'minute1s' ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1s' }] : [])] } })); }
    const img = Buffer.from(j.contents[0].parts[1].inline_data.data, 'base64').toString();
    if (img.startsWith('slow')) {
      active++; maxActive = Math.max(maxActive, active);
      return setTimeout(() => { active--; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: OK_JSON }] } }] })); }, 400);
    }
    if (img === 'revoked') { res.writeHead(403); return res.end('{"error":{"status":"PERMISSION_DENIED"}}'); }
    if (img === 'badkey') { res.writeHead(400); return res.end('{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}'); }
    if (img === 'badphoto') { res.writeHead(400); return res.end('{"error":{"code":400,"message":"Unable to process input image.","status":"INVALID_ARGUMENT"}}'); }
    if (img === 'hang') return; // never answer
    if (img === 'hang2') { req.socket.on('close', () => { upstreamClosed = true; }); return; } // never answers; records whether ClearBill hung up on us
    if (img === 'badjson' || img === 'notobject') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: img === 'badjson' ? '{"is_hospital_bill": true, "line_items": [{"item": "BED' : '[1,2,3]' }] } }] }));
    }
    if (img === 'secret') { res.writeHead(500); return res.end('SECRET_UPSTREAM_DETAIL key=AIzaFAKE'); }
    if (img === 'quota') { res.writeHead(429); return res.end('{"error":{"status":"RESOURCE_EXHAUSTED"}}'); }
    if (img === 'prepaid') { res.writeHead(402); return res.end('{"error":{"code":402,"message":"Your prepayment credits are depleted.","status":"RESOURCE_EXHAUSTED"}}'); }
    if (img === 'overload') { res.writeHead(503); return res.end('{"error":"high demand"}'); }
    // R14 impact-counter pages: one List I item (Rs 200) + one Lists II-IV item (Rs 410); an implausible page; a non-bill
    const PAGES = {
      impact: { is_hospital_bill: true, header: {}, line_items: [{ item: 'GLOVES EXAMINATION', quantity: 1, total: 200 }, { item: 'ADMISSION SERVICES 10003', quantity: 1, total: 410 }, { item: 'ROOM RENT', quantity: 1, total: 4500 }] },
      huge: { is_hospital_bill: true, header: {}, line_items: [{ item: 'GLOVES EXAMINATION', quantity: 1, total: 5000000 }] },
      notbill: { is_hospital_bill: false, header: {}, line_items: [] },
      pii: { is_hospital_bill: true, header: { patient_name: 'Ravi Kumar', patient_uhid: 'UH-4471', patient_address: '12 MG Road', patient_age: '41', patient_gender: 'M', patient_hospital_id: 'IP-9', patient_gstin: 'X', insurance_info: 'Policy P-77', hospital_name: 'City Hospital', gross_amount: 100 }, line_items: [{ item: 'BED CHARGES', quantity: 1, total: 100 }] },
      reply: { is_insurer_letter: true, text: 'We regret that the deduction stands as per clause 4.2 of your policy.', letter_date: '05/10/2026', reference: 'GRV-123' },
    };
    if (PAGES[img]) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(PAGES[img]) }] } }] })); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: img === 'empty' ? '' : '```json\n' + OK_JSON + '\n```' }] } }] }));
  });
});

let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (extra ? '  -> ' + extra : '')); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function req(port, method, p, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      const c = []; res.on('data', d => c.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(c) }));
    });
    r.on('error', reject); if (body) r.write(body); r.end();
  });
}
const text = r => r.raw.toString('utf8');
const post = (port, image, extra = {}) => req(port, 'POST', '/api/read-bill', {
  body: JSON.stringify({ mime_type: 'image/jpeg', data: Buffer.from(image).toString('base64'), ...extra }),
  headers: { 'Content-Type': 'application/json', ...(extra._h || {}) },
});
const postH = (port, image, h) => req(port, 'POST', '/api/read-bill', {
  body: JSON.stringify({ mime_type: 'image/jpeg', data: Buffer.from(image).toString('base64') }),
  headers: { 'Content-Type': 'application/json', ...h },
});

const servers = [];
async function start(port, env) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(port), ...env }, stdio: 'ignore' });
  servers.push(child);
  for (let i = 0; i < 60; i++) { try { await req(port, 'GET', '/api/config'); return; } catch (e) { await sleep(100); } }
  throw new Error('server did not start on ' + port);
}

(async () => {
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + mock.address().port;
  const common = { GEMINI_API_KEY: 'k', GEMINI_BASE: base };
  const P = 18521;
  try {
    await start(P, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', MAX_BODY_BYTES: String(1024 * 1024), UPSTREAM_TIMEOUT_MS: '500' });

    console.log('== static files: allowlist only');
    let r = await req(P, 'GET', '/');
    ok(r.status === 200 && /<title>ClearBill/.test(text(r)), 'GET / serves the app');
    for (const f of ['/manifest.json', '/icon.svg', '/index.html']) { r = await req(P, 'GET', f); ok(r.status === 200, 'GET ' + f + ' is served'); }
    for (const f of ['/server.js', '/Dockerfile', '/deploy.sh', '/DEPLOY.md', '/README.md', '/firebase.json', '/lib/checks.js', '/lib/build_checks.js', '/../server.js', '/%2e%2e/server.js', '/lib/', '/webhook/whatsapp']) {
      r = await req(P, 'GET', f); ok(r.status === 404, 'GET ' + f + ' is 404');
    }
    r = await req(P, 'GET', '/api/config'); ok(r.status === 200 && JSON.parse(text(r)).proxy === true, '/api/config still reports the proxy');

    console.log('== transfer: gzip, ETag, always-revalidate');
    const plain = await req(P, 'GET', '/');
    const gz = await req(P, 'GET', '/', { headers: { 'Accept-Encoding': 'gzip' } });
    ok(gz.headers['content-encoding'] === 'gzip' && zlib.gunzipSync(gz.raw).equals(plain.raw), 'gzip body decompresses to exactly the plain body');
    ok(gz.raw.length < plain.raw.length / 2, 'gzip is less than half the size (' + gz.raw.length + ' vs ' + plain.raw.length + ')');
    ok(/no-cache/.test(plain.headers['cache-control']), 'Cache-Control: no-cache (a redeploy shows on the next load)');
    r = await req(P, 'GET', '/', { headers: { 'If-None-Match': plain.headers.etag } });
    ok(r.status === 304 && r.raw.length === 0, 'matching ETag answers 304 with no body');
    r = await req(P, 'GET', '/', { headers: { 'If-None-Match': '"stale"' } });
    ok(r.status === 200, 'a stale ETag gets the full page');
    ok(plain.raw.equals(fs.readFileSync(path.join(__dirname, '..', 'index.html'))), 'the served page is byte-identical to index.html');

    console.log('== proxy: input validation');
    r = await post(P, 'a photo'); ok(r.status === 200 && JSON.parse(text(r)).is_hospital_bill === true, 'a photo is read and the code fence stripped');
    r = await req(P, 'POST', '/api/read-bill', { body: JSON.stringify({ mime_type: 'text/plain', data: 'aGk=' }), headers: { 'Content-Type': 'application/json' } });
    ok(r.status === 415, 'non-image mime type is refused (415)');
    r = await req(P, 'POST', '/api/read-bill', { body: JSON.stringify({ mime_type: 'application/pdf', data: 'aGk=' }), headers: { 'Content-Type': 'application/json' } });
    ok(r.status === 415, 'PDF is refused (415) rather than sent to a paid call');
    r = await req(P, 'POST', '/api/read-bill', { body: JSON.stringify({ mime_type: 'image/jpeg' }), headers: { 'Content-Type': 'application/json' } });
    ok(r.status === 400, 'missing image data is 400');
    r = await req(P, 'POST', '/api/read-bill', { body: 'not json', headers: { 'Content-Type': 'application/json' } });
    ok(r.status === 400, 'malformed JSON is 400');
    const before = upstreamCalls;
    r = await req(P, 'POST', '/api/read-bill', { body: JSON.stringify({ mime_type: 'image/jpeg', data: 'A'.repeat(2 * 1024 * 1024) }), headers: { 'Content-Type': 'application/json' } });
    ok(r.status === 413 && JSON.parse(text(r)).error === 'too_large', 'an oversized body gets a proper 413 (not a dropped connection)', 'status ' + r.status);
    ok(upstreamCalls === before, 'the oversized body never reached Google');

    console.log('== R33: personal details never leave the server');
    r = await post(P, 'pii'); const pj = r.status === 200 ? JSON.parse(text(r)) : {};
    ok(r.status === 200 && pj.header && pj.header.hospital_name === 'City Hospital' && pj.header.gross_amount === 100 && pj.line_items.length === 1, 'a page is still read and returned');
    ok(!['patient_name', 'patient_uhid', 'patient_address', 'patient_age', 'patient_gender', 'patient_hospital_id', 'patient_gstin', 'insurance_info'].some(k => k in pj.header) && !/Ravi Kumar|UH-4471|MG Road|P-77/.test(text(r)), 'a model that returns the name, UHID, address, age, gender, patient ID, GSTIN and policy anyway: the server removes all of them before answering');
    ok(!/patient_name|patient_uhid|patient_address|patient_age|insurance_info/.test(lastPrompt) && /do not copy any detail that identifies the patient/.test(lastPrompt), 'the prompt sent to Google no longer asks for any of them, and says not to copy them');
    const promptOfS = (src, name) => { const m = new RegExp('const ' + name + ' ?= ?`([\\s\\S]*?)`;').exec(src); return m && m[1].replace(/\r\n/g, '\n'); };
    const pageSrc33 = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'), srvSrc33 = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    ok(!!promptOfS(pageSrc33, 'EXTRACT_PROMPT') && promptOfS(pageSrc33, 'EXTRACT_PROMPT') === promptOfS(srvSrc33, 'EXTRACT_PROMPT'), 'the bill prompt in the page (own key) and on the server are the same text');
    const fieldsOf = src => (/const PRIVATE_FIELDS ?= ?(\[[^\]]*\])/.exec(src) || [])[1];
    ok(!!fieldsOf(pageSrc33) && JSON.stringify(eval(fieldsOf(pageSrc33))) === JSON.stringify(eval(fieldsOf(srvSrc33))), 'the page and the server remove the same personal fields');

    console.log('== proxy: upstream failures are sanitised');
    r = await post(P, 'secret');
    ok(r.status === 502 && !/SECRET_UPSTREAM|AIzaFAKE/.test(text(r)), "Google's raw error body (and any key in it) is never forwarded");
    r = await post(P, 'overload'); ok(r.status === 503, 'upstream 503 stays a 503 with a plain message');
    r = await post(P, 'empty'); ok(r.status === 502 && JSON.parse(text(r)).error === 'empty', 'an empty model answer is a clear 502, not a 200 with an empty body');
    const t0 = Date.now(); r = await post(P, 'hang');
    ok(r.status === 504 && Date.now() - t0 < 3000, 'a hanging upstream times out with 504 instead of waiting forever');

    console.log('== abuse limits: per IP');
    await start(P + 1, { ...common, RATE_MAX_PER_IP: '3', DAILY_CAP: '100000' });
    const a = ip => postH(P + 1, 'a photo', { 'X-Forwarded-For': ip });
    ok((await a('9.9.9.9')).status === 200 && (await a('9.9.9.9')).status === 200 && (await a('9.9.9.9')).status === 200, 'first 3 calls from one IP are served');
    r = await a('9.9.9.9');
    ok(r.status === 429 && JSON.parse(text(r)).error === 'busy' && r.headers['retry-after'], 'the 4th is refused with an honest 429 + Retry-After');
    r = await a('8.8.8.8'); ok(r.status === 200, 'a different IP is unaffected');
    r = await postH(P + 1, 'a photo', { 'X-Forwarded-For': '1.1.1.1, 9.9.9.9' });
    ok(r.status === 429, 'a spoofed left-most X-Forwarded-For entry does not bypass the limit');
    r = await postH(P + 1, 'a photo', { 'X-Forwarded-For': '2.2.2.2, 9.9.9.9' });
    ok(r.status === 429, '...even when it is rotated');

    console.log('== abuse limits: daily cap');
    await start(P + 2, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '2' });
    ok((await postH(P + 2, 'a photo', { 'X-Forwarded-For': '3.3.3.3' })).status === 200 && (await postH(P + 2, 'a photo', { 'X-Forwarded-For': '4.4.4.4' })).status === 200, 'calls under the daily cap are served');
    r = await postH(P + 2, 'a photo', { 'X-Forwarded-For': '5.5.5.5' });
    ok(r.status === 429 && /busy/i.test(text(r)), 'over the daily cap: an honest "busy" message, from any IP');
    r = await req(P + 2, 'GET', '/'); ok(r.status === 200, 'the static app still loads when the proxy is capped');

    console.log('== R3a: invalid requests do not spend the cap');
    await start(P + 4, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '2', MAX_BODY_BYTES: String(1024 * 1024) });
    const beforeInvalid = upstreamCalls;
    const bads = [];
    for (let i = 0; i < 2; i++) {
      bads.push((await req(P + 4, 'POST', '/api/read-bill', { body: 'not json', headers: { 'Content-Type': 'application/json' } })).status);
      bads.push((await req(P + 4, 'POST', '/api/read-bill', { body: JSON.stringify({ mime_type: 'application/pdf', data: 'aGk=' }), headers: { 'Content-Type': 'application/json' } })).status);
      bads.push((await req(P + 4, 'POST', '/api/read-bill', { body: JSON.stringify({ mime_type: 'image/jpeg' }), headers: { 'Content-Type': 'application/json' } })).status);
      bads.push((await req(P + 4, 'POST', '/api/read-bill', { body: JSON.stringify({ mime_type: 'image/jpeg', data: 'A'.repeat(2 * 1024 * 1024) }), headers: { 'Content-Type': 'application/json' } })).status);
    }
    ok(bads.join(',') === '400,415,400,413,400,415,400,413', 'eight malformed, wrong-type and oversized requests are refused with the right codes (' + bads.join(',') + ')');
    ok(upstreamCalls === beforeInvalid, 'none of them reached Google');
    ok((await post(P + 4, 'a photo')).status === 200 && (await post(P + 4, 'a photo')).status === 200, 'after eight invalid requests the two valid reads of a cap of 2 are still served');
    r = await post(P + 4, 'a photo'); ok(r.status === 429 && JSON.parse(text(r)).error === 'busy', 'the cap still holds: a third valid read is "busy"');

    console.log('== R3a: unreadable answers and disconnects');
    r = await post(P, 'badjson'); ok(r.status === 502 && JSON.parse(text(r)).error === 'unreadable' && !/BED/.test(text(r)), 'a cut-off Gemini answer becomes a plain 502, never a 200 with broken JSON');
    r = await post(P, 'notobject'); ok(r.status === 502 && JSON.parse(text(r)).error === 'unreadable', 'an answer that is JSON but not an object is also a 502');
    upstreamClosed = false;
    await start(P + 5, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', UPSTREAM_TIMEOUT_MS: '20000' });
    await new Promise(resolve => {
      const cr = http.request({ host: '127.0.0.1', port: P + 5, method: 'POST', path: '/api/read-bill', headers: { 'Content-Type': 'application/json' } });
      cr.on('error', () => {}); cr.on('response', () => {});
      cr.end(JSON.stringify({ mime_type: 'image/jpeg', data: Buffer.from('hang2').toString('base64') }));
      setTimeout(() => { cr.destroy(); resolve(); }, 500);
    });
    for (let i = 0; i < 20 && !upstreamClosed; i++) await sleep(100);
    ok(upstreamClosed, 'when the phone disconnects, ClearBill hangs up on Google too (it did not wait for the 20 s timeout)');

    console.log('== not configured');
    await start(P + 3, { GEMINI_API_KEY: '' });
    r = await post(P + 3, 'a photo'); ok(r.status === 501, 'no key: 501, and nothing is called');
    r = await req(P + 3, 'GET', '/api/config'); ok(JSON.parse(text(r)).proxy === false, '/api/config says proxy is off');

    console.log('== My Bills: not configured');
    r = await req(P + 3, 'GET', '/api/config'); ok(JSON.parse(text(r)).bills === false, '/api/config says bills is off when unset');
    r = await req(P + 3, 'GET', '/api/bills', { headers: { Authorization: 'Bearer whatever' } });
    ok(r.status === 501, 'GET /api/bills is 501 when Google sign-in is not configured');

    console.log('== My Bills: auth + CRUD against a mock Google + mock Firestore');
    const crypto2 = require('crypto');
    const b64url2 = buf => Buffer.from(buf).toString('base64url');
    const { publicKey: billsPub, privateKey: billsPriv } = crypto2.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const billsJwk = { ...billsPub.export({ format: 'jwk' }), kid: 'srv-test-key', alg: 'RS256', use: 'sig' };
    const BILLS_CLIENT_ID = 'bills-test-client.apps.googleusercontent.com';
    const certsSrv = http.createServer((req2, res2) => { res2.writeHead(200, { 'Content-Type': 'application/json' }); res2.end(JSON.stringify({ keys: [billsJwk] })); });
    await new Promise(r2 => certsSrv.listen(0, '127.0.0.1', r2));
    function mintToken(sub, extra) {
      const now2 = Math.floor(Date.now() / 1000);
      const header = { alg: 'RS256', typ: 'JWT', kid: 'srv-test-key' };
      const payload = { iss: 'https://accounts.google.com', aud: BILLS_CLIENT_ID, sub, email: sub + '@example.com', email_verified: true, iat: now2 - 5, exp: now2 + 3600, ...extra };
      const h = b64url2(JSON.stringify(header)), p = b64url2(JSON.stringify(payload));
      const sig = crypto2.sign('RSA-SHA256', Buffer.from(h + '.' + p), billsPriv);
      return h + '.' + p + '.' + b64url2(sig);
    }
    // Minimal mock Firestore REST server — same shape as lib/test_firestore_rest.js's.
    const fsStore = new Map(); let fsNextId = 1, fsCounts = 0; const FS_PROJECT = 'bills-test-project';
    const fsSrv = http.createServer((req2, res2) => {
      const chunks = []; req2.on('data', c => chunks.push(c));
      req2.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
        const prefix = `/v1/projects/${FS_PROJECT}/databases/(default)/documents/`;
        if (!req2.url.startsWith(prefix)) { res2.writeHead(404); return res2.end('{}'); }
        const rest = req2.url.slice(prefix.length); const [pathPart, query] = rest.split('?');
        if (req2.method === 'POST' && pathPart.endsWith(':runAggregationQuery')) {
          fsCounts++;
          const coll = pathPart.replace(':runAggregationQuery', '') + '/' + body.structuredAggregationQuery.structuredQuery.from[0].collectionId + '/';
          const n = [...fsStore.keys()].filter(k => k.startsWith(coll) && !k.slice(coll.length).includes('/')).length;
          res2.writeHead(200, { 'Content-Type': 'application/json' });
          return res2.end(JSON.stringify([{ result: { aggregateFields: { n: { integerValue: String(Math.min(n, +body.structuredAggregationQuery.aggregations[0].count.upTo)) } } }, readTime: 'x' }]));
        }
        if (req2.method === 'POST') {
          const id = 'doc' + (fsNextId++); const full = pathPart + '/' + id;
          fsStore.set(full, body.fields);
          res2.writeHead(200, { 'Content-Type': 'application/json' });
          return res2.end(JSON.stringify({ name: `projects/${FS_PROJECT}/databases/(default)/documents/${full}`, fields: body.fields }));
        }
        if (req2.method === 'GET') {
          const collPrefix = pathPart + '/';
          const docs = [...fsStore.entries()].filter(([k]) => k.startsWith(collPrefix) && !k.slice(collPrefix.length).includes('/')).map(([k, fields]) => ({ name: `projects/${FS_PROJECT}/databases/(default)/documents/${k}`, fields }));
          res2.writeHead(200, { 'Content-Type': 'application/json' });
          return res2.end(JSON.stringify({ documents: docs }));
        }
        if (req2.method === 'PATCH') {
          if (!fsStore.has(pathPart)) { res2.writeHead(404); return res2.end(JSON.stringify({ error: { message: 'no doc' } })); }
          const existing = fsStore.get(pathPart);
          const mask = (query || '').split('&').filter(s => s.startsWith('updateMask.fieldPaths=')).map(s => decodeURIComponent(s.split('=')[1]));
          for (const k of mask) existing[k] = body.fields[k];
          fsStore.set(pathPart, existing);
          res2.writeHead(200, { 'Content-Type': 'application/json' });
          return res2.end(JSON.stringify({ name: `projects/${FS_PROJECT}/databases/(default)/documents/${pathPart}`, fields: existing }));
        }
        if (req2.method === 'DELETE') {
          if (!fsStore.has(pathPart)) { res2.writeHead(404); return res2.end(JSON.stringify({ error: { message: 'not found' } })); }
          fsStore.delete(pathPart); res2.writeHead(204); return res2.end();
        }
        res2.writeHead(404); res2.end('{}');
      });
    });
    await new Promise(r2 => fsSrv.listen(0, '127.0.0.1', r2));
    const billsEnv = {
      GOOGLE_CLIENT_ID: BILLS_CLIENT_ID, FIRESTORE_PROJECT_ID: FS_PROJECT,
      FIRESTORE_BASE: `http://127.0.0.1:${fsSrv.address().port}`,
      GOOGLE_CERTS_URL: `http://127.0.0.1:${certsSrv.address().port}/certs`,
      GOOGLE_ACCESS_TOKEN: 'fake-server-side-token', GEMINI_API_KEY: '',
    };
    await start(P + 6, billsEnv);
    r = await req(P + 6, 'GET', '/api/config'); ok(JSON.parse(text(r)).bills === true && JSON.parse(text(r)).googleClientId === BILLS_CLIENT_ID, '/api/config reports bills on, with the (non-secret) client id');

    r = await req(P + 6, 'GET', '/api/bills'); ok(r.status === 401, 'no Authorization header: 401');
    r = await req(P + 6, 'GET', '/api/bills', { headers: { Authorization: 'Bearer not-a-real-jwt' } }); ok(r.status === 401, 'a garbage bearer token: 401');
    r = await req(P + 6, 'GET', '/api/bills', { headers: { Authorization: 'Bearer ' + mintToken('alice', { aud: 'someone-else' }) } });
    ok(r.status === 401, "a token minted for a DIFFERENT app's client id: 401");

    const aliceAuth = { Authorization: 'Bearer ' + mintToken('alice-sub') };
    r = await req(P + 6, 'GET', '/api/bills', { headers: aliceAuth });
    ok(r.status === 200 && JSON.parse(text(r)).bills.length === 0, 'signed in with no saved bills yet: empty list');

    r = await req(P + 6, 'POST', '/api/bills', { headers: { ...aliceAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ hospitalName: 'Test Hospital', netPayable: 41396, explainedPct: 22, status: 'sent', ignoredField: 'should not be stored' }) });
    ok(r.status === 201, 'creating a bill while signed in: 201');
    const created = JSON.parse(text(r)).bill;
    ok(created.hospitalName === 'Test Hospital' && created.netPayable === 41396, 'the created bill has the fields we sent');
    ok(created.ignoredField === undefined, 'a field outside the allow-list is silently dropped, never stored');
    ok(typeof created.savedAt === 'string' && created.savedAt.length > 0, 'savedAt is set by the server');

    const bobAuth = { Authorization: 'Bearer ' + mintToken('bob-sub') };
    r = await req(P + 6, 'GET', '/api/bills', { headers: bobAuth });
    ok(r.status === 200 && JSON.parse(text(r)).bills.length === 0, "a different signed-in user (bob) does not see alice's bill");

    r = await req(P + 6, 'PATCH', '/api/bills/' + created.id, { headers: { ...bobAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'resolved' }) });
    ok(r.status === 404, "bob cannot update alice's bill (scoped by uid in the Firestore path, so it's simply not found under bob's uid)");

    r = await req(P + 6, 'PATCH', '/api/bills/' + created.id, { headers: { ...aliceAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'insurer_responded', note: 'Refunded ₹1,200', netPayable: 999999 }) });
    ok(r.status === 200, 'alice can update her own bill');
    const patched = JSON.parse(text(r)).bill;
    ok(patched.status === 'insurer_responded' && patched.note === 'Refunded ₹1,200', 'status and note were updated');
    ok(patched.netPayable === 41396, 'netPayable is NOT patchable (outside the allow-list) — the original saved amount is untouched even though it was sent in the request body');

    console.log('== My Bills (R13): the "sent on" date');
    const patchSent = v => req(P + 6, 'PATCH', '/api/bills/' + created.id, { headers: { ...aliceAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ sentOn: v }) });
    r = await patchSent('2026-09-20'); ok(r.status === 200 && JSON.parse(text(r)).bill.sentOn === '2026-09-20', 'a real past date is saved');
    r = await patchSent(null); ok(r.status === 200 && JSON.parse(text(r)).bill.sentOn === null, 'null clears it');
    const future = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
    for (const [bad, why] of [['2026-02-30', 'an impossible date'], ['20/09/2026', 'a non-ISO format'], [future, 'a date in the future'], [12345, 'a number'], ['2026-09-20T10:00', 'a date with a time']]) {
      r = await patchSent(bad); ok(r.status === 400, why + ' is refused (400), not stored', 'status ' + r.status);
    }
    r = await req(P + 6, 'POST', '/api/bills', { headers: { ...aliceAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ hospitalName: 'X', sentOn: 'yesterday' }) });
    ok(r.status === 400, 'a bad sent-on date on a NEW bill is refused too');

    r = await req(P + 6, 'DELETE', '/api/bills/' + created.id, { headers: bobAuth });
    ok(r.status === 500 || r.status === 404, "bob deleting alice's bill id fails (not found under bob's own uid)");
    r = await req(P + 6, 'GET', '/api/bills', { headers: aliceAuth });
    ok(JSON.parse(text(r)).bills.length === 1, "...and alice's bill is still there");

    r = await req(P + 6, 'DELETE', '/api/bills/' + created.id, { headers: aliceAuth });
    ok(r.status === 200, 'alice deletes her own bill');
    r = await req(P + 6, 'GET', '/api/bills', { headers: aliceAuth });
    ok(JSON.parse(text(r)).bills.length === 0, 'it is gone');

    console.log('== My Bills: payload size limit');
    r = await req(P + 6, 'POST', '/api/bills', { headers: { ...aliceAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ letter: 'x'.repeat(300 * 1024) }) });
    ok(r.status === 413, 'an oversized bill record is refused with 413, not silently truncated or dropped');

    console.log('== R16: My Bills - field types and sizes');
    const saveA = (o, auth = aliceAuth) => req(P + 6, 'POST', '/api/bills', { headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(o) });
    r = await req(P + 6, 'POST', '/api/bills', { headers: { ...aliceAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ letter: 'x'.repeat(41 * 1024) }) });
    ok(r.status === 413, 'the body limit is now 40 KB (a 41 KB letter is refused with 413; it used to allow 256 KB)');
    for (const [o, field, why] of [
      [{ netPayable: '41,396' }, 'netPayable', 'an amount sent as text'], [{ netPayable: -5 }, 'netPayable', 'a negative amount'],
      [{ explainedPct: 140 }, 'explainedPct', 'a percentage over 100'], [{ status: 'hacked' }, 'status', 'an unknown status'],
      [{ note: 'n'.repeat(2001) }, 'note', 'a note over 2,000 characters'], [{ letter: 'L'.repeat(30001) }, 'letter', 'a letter over 30,000 characters'],
      [{ hospitalName: { $gt: '' } }, 'hospitalName', 'an object where a name should be'], [{ flagCounts: { listI: -1 } }, 'flagCounts', 'a negative count'],
      [{ flagCounts: [1, 2] }, 'flagCounts', 'a list where counts should be']]) {
      r = await saveA(o); ok(r.status === 400 && JSON.parse(text(r)).field === field, why + ' is refused (400, field "' + field + '")', r.status + ' ' + text(r).slice(0, 80));
    }
    r = await saveA({ hospitalName: 'Ok', netPayable: 41396.5, explainedPct: 22, explainedAmt: 1310, deduction: null, flagCounts: { listI: 3, listIIIV: 2, nppa: 0, duplicates: 1 }, letter: 'Dear Sir', note: '', billDate: '01/06/2025 11:13', sentOn: null });
    ok(r.status === 201, 'a bill exactly like the app sends is saved');
    const okBill = JSON.parse(text(r)).bill;
    r = await req(P + 6, 'PATCH', '/api/bills/' + okBill.id, { headers: { ...aliceAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'hacked' }) });
    ok(r.status === 400, 'an edit with an unknown status is refused');
    r = await req(P + 6, 'PATCH', '/api/bills/' + okBill.id, { headers: { ...aliceAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ note: 7 }) });
    ok(r.status === 400, 'an edit with a number for a note is refused');
    await req(P + 6, 'DELETE', '/api/bills/' + okBill.id, { headers: aliceAuth });

    console.log('== R16: My Bills - per-account limits');
    await start(P + 13, { ...billsEnv, BILLS_MAX_PER_USER: '2' });
    const carolAuth = { Authorization: 'Bearer ' + mintToken('carol-sub') };
    const saveC = o => req(P + 13, 'POST', '/api/bills', { headers: { ...carolAuth, 'Content-Type': 'application/json' }, body: JSON.stringify(o) });
    const c0 = fsCounts;
    r = await saveC({ hospitalName: 'One' }); const r2 = await saveC({ hospitalName: 'Two' }); const r3 = await saveC({ hospitalName: 'Three' });
    ok(r.status === 201 && r2.status === 201 && r3.status === 409 && JSON.parse(text(r3)).error === 'limit' && JSON.parse(text(r3)).max === 2, 'with a limit of 2 saved bills, the third save is refused (409 "limit")');
    ok(fsCounts - c0 === 3, 'each save checks the count with one count query (not by listing every bill)');
    await start(P + 14, { ...billsEnv, BILLS_WRITES_PER_USER: '2' });
    const daveAuth = { Authorization: 'Bearer ' + mintToken('dave-sub') };
    r = await req(P + 14, 'POST', '/api/bills', { headers: { ...daveAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ hospitalName: 'D' }) });
    const dId = JSON.parse(text(r)).bill.id;
    const pD = () => req(P + 14, 'PATCH', '/api/bills/' + dId, { headers: { ...daveAuth, 'Content-Type': 'application/json' }, body: JSON.stringify({ note: 'x' }) });
    r = await pD(); const rD = await pD();
    ok(r.status === 200 && rD.status === 429, 'with 2 saves/edits allowed per account, the third change is refused (429)');
    r = await req(P + 14, 'DELETE', '/api/bills/' + dId, { headers: daveAuth });
    ok(r.status === 200, '...but deleting is never blocked by that limit');

    certsSrv.close(); fsSrv.close();

    console.log('== R14: impact counter (counted by the server from pages it read)');
    let commits = [];
    const impStore = { pages: 0, matchedPaise: 0 };
    const impSrv = http.createServer((req2, res2) => {
      const chunks = []; req2.on('data', c => chunks.push(c));
      req2.on('end', () => {
        if (req2.method === 'POST' && req2.url.endsWith('/documents:commit')) {
          const body = JSON.parse(Buffer.concat(chunks).toString()); commits.push(body);
          for (const t of body.writes[0].updateTransforms) impStore[t.fieldPath] += Number(t.increment.integerValue);
          res2.writeHead(200, { 'Content-Type': 'application/json' }); return res2.end('{}');
        }
        if (req2.method === 'GET' && req2.url.endsWith('/documents/stats/impact')) {
          res2.writeHead(200, { 'Content-Type': 'application/json' });
          return res2.end(JSON.stringify({ name: 'x', fields: { pages: { integerValue: String(impStore.pages) }, matchedPaise: { integerValue: String(impStore.matchedPaise) } } }));
        }
        res2.writeHead(404); res2.end('{}');
      });
    });
    await new Promise(r2 => impSrv.listen(0, '127.0.0.1', r2));
    const impEnv = { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', FIRESTORE_PROJECT_ID: 'imp-test', FIRESTORE_BASE: `http://127.0.0.1:${impSrv.address().port}`, GOOGLE_ACCESS_TOKEN: 'fake-imp-token' };
    await start(P + 7, impEnv);
    r = await req(P + 7, 'GET', '/api/impact');
    ok(r.status === 200 && JSON.parse(text(r)).enabled === true && JSON.parse(text(r)).pages === 0, 'before any read: enabled, 0 pages');
    r = await post(P + 7, 'impact'); ok(r.status === 200, 'a real bill page is read');
    await sleep(300);
    ok(impStore.pages === 1 && impStore.matchedPaise === 61000, 'it is counted: 1 page, Rs 610 (Rs 200 List I + Rs 410 Lists II-IV; room rent not counted)', JSON.stringify(impStore));
    r = await post(P + 7, 'notbill'); await sleep(300);
    ok(impStore.pages === 1, 'a photo the model says is not a bill page is not counted');
    r = await post(P + 7, 'huge'); await sleep(300);
    ok(impStore.pages === 2 && impStore.matchedPaise === 61000, 'a page claiming over Rs 1 lakh of matched charges counts as a page, but its amount is not added');
    r = await post(P + 7, 'overload'); await sleep(300);
    ok(impStore.pages === 2, 'a failed read is not counted');
    ok(commits.every(c => JSON.stringify(c).length < 600 && !/GLOVES|ADMISSION|ROOM/i.test(JSON.stringify(c))), 'nothing from the bill itself is ever sent to the counter - only the two numbers');
    r = await req(P + 7, 'GET', '/api/impact'); const imp = JSON.parse(text(r));
    ok(imp.pages === 2 && imp.matched === 610 && imp.since === '2026-10-05', '/api/impact reports 2 pages, Rs 610, since 2026-10-05');
    r = await req(P + 7, 'POST', '/api/impact', { body: JSON.stringify({ pages: 999999 }), headers: { 'Content-Type': 'application/json' } });
    ok(r.status === 404 && impStore.pages === 2, 'there is no way to POST a number to the counter from outside');
    r = await req(P + 3, 'GET', '/api/impact'); ok(JSON.parse(text(r)).enabled === false, 'with no Firestore configured the counter is simply off');

    console.log('== R14: reader status in /api/config');
    r = await req(P + 7, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'overloaded', 'right after Google answered 503 (and nothing has succeeded since), the reader reports "overloaded"');
    await post(P + 7, 'impact'); await sleep(200);
    r = await req(P + 7, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'ok', 'a successful read clears it back to "ok"');
    await start(P + 8, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '1' });
    r = await req(P + 8, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'ok', 'with reads left today: "ok"');
    await post(P + 8, 'a photo');
    r = await req(P + 8, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'busy', 'once today\'s cap is used: "busy", before anyone has to try and fail');
    r = await req(P + 3, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'off', 'with no server key: "off"');
    console.log("== R24: the insurer's reply, read with the same protections as a bill page");
    const promptOf = (src, name) => { const m = new RegExp('const ' + name + ' ?= ?`([\\s\\S]*?)`;').exec(src); return m && m[1]; };
    const pageSrc = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'), srvSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    ok(!!promptOf(pageSrc, 'REPLY_PROMPT') && promptOf(pageSrc, 'REPLY_PROMPT') === promptOf(srvSrc, 'REPLY_PROMPT'), 'the reply prompt in the page (own key) and on the server are the same text');
    const postReply = (port, image, mime) => req(port, 'POST', '/api/read-reply', { body: JSON.stringify({ mime_type: mime || 'image/jpeg', data: Buffer.from(image).toString('base64') }), headers: { 'Content-Type': 'application/json' } });
    const pagesBefore = impStore.pages;
    r = await postReply(P + 7, 'reply'); const rj = r.status === 200 ? JSON.parse(text(r)) : {};
    ok(r.status === 200 && rj.is_insurer_letter === true && /clause 4.2/.test(rj.text) && rj.reference === 'GRV-123', 'a photo of the reply is read and its text returned');
    ok(/is_insurer_letter/.test(lastPrompt) && /Do not summarise/.test(lastPrompt) && !/is_hospital_bill/.test(lastPrompt), 'it is read with the reply prompt (copy the text exactly), not the bill prompt');
    await sleep(300); ok(impStore.pages === pagesBefore, 'a reply is never counted as a bill page read');
    r = await postReply(P + 7, 'reply', 'application/pdf'); ok(r.status === 415, 'only photos are accepted, as for bills');
    r = await postReply(P + 7, 'badjson'); ok(r.status === 502 && JSON.parse(text(r)).error === 'unreadable', 'a cut-off answer is a plain "unreadable" error, as for bills');
    r = await postReply(P + 8, 'reply'); ok(r.status === 429, 'it shares the daily cap with bill reading (no second free quota)');
    impSrv.close();

    console.log('== R16: security headers and Content Security Policy');
    const page = await req(P, 'GET', '/');
    const csp = page.headers['content-security-policy'] || '';
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => require('crypto').createHash('sha256').update(m[1].replace(/\r\n?/g, '\n')).digest('base64'));
    ok(inline.length === 1 && csp.includes("'sha256-" + inline[0] + "'"), "the page's CSP allows its one inline script by hash (worked out from the served file, line endings as the browser sees them)");
    const scriptSrc = (/script-src ([^;]*)/.exec(csp) || [])[1] || '';
    ok(scriptSrc && !/unsafe-inline|unsafe-eval|\*/.test(scriptSrc), 'script-src has no unsafe-inline, unsafe-eval or wildcard: an injected script cannot run', scriptSrc.slice(0, 120));
    ok(/frame-ancestors 'none'/.test(csp) && /object-src 'none'/.test(csp) && /base-uri 'none'/.test(csp), "frame-ancestors, object-src and base-uri are all 'none'");
    for (const [p, what] of [['/', 'the page'], ['/api/config', 'an API answer'], ['/nope', 'a 404']]) {
      r = await req(P, 'GET', p);
      ok(r.headers['x-content-type-options'] === 'nosniff' && r.headers['x-frame-options'] === 'DENY' && r.headers['referrer-policy'] === 'strict-origin-when-cross-origin', what + ' carries nosniff, X-Frame-Options DENY and a referrer policy');
    }
    ok(!(await req(P, 'GET', '/api/config')).headers['content-security-policy'], 'the CSP is sent with the page, not with JSON answers');
    const br = await req(P, 'GET', '/', { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
    const gz2 = await req(P, 'GET', '/', { headers: { 'Accept-Encoding': 'gzip' } });
    ok(br.headers['content-encoding'] === 'br' && zlib.brotliDecompressSync(br.raw).equals(page.raw), 'a browser that accepts brotli gets brotli, and it decompresses to exactly the page');
    ok(br.raw.length < gz2.raw.length, `brotli is smaller than gzip (${br.raw.length} vs ${gz2.raw.length} bytes)`);

    console.log('== R22: link-preview image and robots.txt');
    const og = await req(P, 'GET', '/og.png', { headers: { 'Accept-Encoding': 'gzip, br' } });
    ok(og.status === 200 && og.headers['content-type'] === 'image/png' && !og.headers['content-encoding'] && og.raw.slice(1, 4).toString() === 'PNG' && og.raw.length < 300 * 1024,
      'the preview image is served as a PNG, not re-compressed, under the 300 KB WhatsApp limit (' + og.raw.length + ' bytes)');
    r = await req(P, 'GET', '/robots.txt'); ok(r.status === 200 && /^User-agent: \*\s+Allow: \//.test(text(r)), 'robots.txt lets search engines in');
    ok(/<meta property="og:image" content="https:\/\/[^"]+\/og\.png">/.test(text(page)) && /<meta name="description"/.test(text(page)), 'the page carries a description and a preview image for shared links');
    for (const f of ['/og.PNG', '/robots.txt/../server.js', '/lib/checks.js']) { r = await req(P, 'GET', f); ok(r.status === 404, f + ' is still 404'); }

    console.log('== R16: upload size and attempts');
    await start(P + 9, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000' });
    r = await post(P + 9, 'x'.repeat(Math.ceil(10.5 * 1024 * 1024 * 3 / 4))); ok(r.status === 413, 'the default upload limit is now 10 MB (a 10.5 MB upload is refused with 413)');
    r = await post(P + 9, 'a photo'); ok(r.status === 200, 'a normal photo is still read');
    await start(P + 10, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', ATTEMPT_MAX_PER_IP: '3' });
    const u0 = upstreamCalls;
    for (let i = 0; i < 3; i++) { r = await req(P + 10, 'POST', '/api/read-bill', { body: 'not json', headers: { 'Content-Type': 'application/json' } }); }
    ok(r.status === 400, 'malformed requests are still answered 400 ...');
    r = await post(P + 10, 'a photo'); ok(r.status === 429, '... but they count toward the attempts limit: after 3, even a valid photo gets 429');
    ok(upstreamCalls === u0, 'none of it reached the paid call');

    console.log('== R16: photos read at the same time');
    await start(P + 11, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', READ_INFLIGHT_MAX: '2', READ_QUEUE_MAX: '1', UPSTREAM_TIMEOUT_MS: '20000' });
    maxActive = 0;
    let rs = await Promise.all([1, 2, 3, 4].map(i => post(P + 11, 'slow' + i)));
    const codes = rs.map(x => x.status).sort().join(',');
    ok(codes === '200,200,200,503', 'with 2 at a time and 1 waiting, 4 photos at once: 3 are read and 1 is told to try again in a moment (' + codes + ')');
    ok(maxActive === 2, 'Google never had more than 2 of them at once (' + maxActive + ')');
    ok(JSON.parse(text(rs.find(x => x.status === 503))).error === 'overloaded' && rs.find(x => x.status === 503).headers['retry-after'] === '30', 'the refusal is a plain "overloaded" with Retry-After: 30');
    await start(P + 12, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', READ_INFLIGHT_MAX: '2', UPSTREAM_TIMEOUT_MS: '20000' });
    maxActive = 0;
    const big = i => 'slow' + i + 'z'.repeat(3 * 1024 * 1024);
    rs = await Promise.all([1, 2, 3, 4, 5, 6].map(i => post(P + 12, big(i))));
    ok(rs.every(x => x.status === 200) && maxActive === 2, `six 3 MB photos uploaded at once are all read, 2 at a time (${rs.map(x => x.status).join(',')}; max ${maxActive})`);
    await start(P + 15, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', READ_INFLIGHT_MAX: '1', READ_QUEUE_WAIT_MS: '150', UPSTREAM_TIMEOUT_MS: '20000' });
    rs = await Promise.all([post(P + 15, 'slowA'), post(P + 15, 'slowB')]);
    ok(rs[0].status === 200 && rs[1].status === 503, 'a photo that waits longer than the queue allows is told to try again, not left hanging');
    r = await post(P + 15, 'a photo'); ok(r.status === 200, 'and the slot is free again afterwards');

    console.log('== R16: a refused key or retired model shows as "broken"');
    await start(P + 16, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000' });
    r = await post(P + 16, 'badphoto');
    ok(r.status === 502 && JSON.parse(text(r)).error === 'upstream', 'Google refusing one photo (400, not about the key) is an ordinary failed read');
    r = await req(P + 16, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'ok', '...and does not mark the service broken');
    r = await post(P + 16, 'revoked');
    ok(r.status === 502 && JSON.parse(text(r)).error === 'broken' && !/PERMISSION/.test(text(r)), 'Google refusing the key (403) answers "broken", without passing on Google\'s text');
    r = await req(P + 16, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'broken', '/api/config now says "broken", so the page can offer the own-key box before anyone tries');
    r = await post(P + 16, 'a photo');
    r = await req(P + 16, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'ok', 'a successful read clears it');
    r = await post(P + 16, 'badkey'); r = await req(P + 16, 'GET', '/api/config');
    ok(JSON.parse(text(r)).reader === 'broken', 'a 400 that names an invalid API key also counts as broken');


    console.log('== R31: the reader knows its limits (lib/reader_quota.js, pure)');
    const Q = require('./reader_quota');
    ok(Q.quotaDay(Date.parse('2026-10-22T06:30:00Z')) === '2026-10-21' && Q.quotaDay(Date.parse('2026-10-22T07:30:00Z')) === '2026-10-22', "Google's quota day turns over at midnight Pacific time (07:00 UTC in October, daylight saving)");
    ok(Q.quotaDay(Date.parse('2026-12-01T07:30:00Z')) === '2026-11-30' && Q.quotaDay(Date.parse('2026-12-01T08:30:00Z')) === '2026-12-01', '... and at 08:00 UTC in winter');
    ok(JSON.stringify(Q.chainFromEnv({})) === JSON.stringify(['gemini-3.6-flash', ...Q.BACKUP_MODELS]) && JSON.stringify(Q.chainFromEnv({ GEMINI_MODEL: 'gemini-x' })) === JSON.stringify(['gemini-x', ...Q.BACKUP_MODELS]) && JSON.stringify(Q.chainFromEnv({ GEMINI_MODELS: 'a, b' })) === '["a","b"]', 'the chain: the main model, then the scored backups (' + (Q.BACKUP_MODELS.join() || 'none yet') + '); the live GEMINI_MODEL names the main one; GEMINI_MODELS replaces it');
    ok(Q.readQuotaAnswer('{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}').perDay === true && Q.readQuotaAnswer('{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}').perDay === false && Q.readQuotaAnswer('"retryDelay": "41s"').retryMs === 41000, "a 429 is read for which limit it is, and Google's retry delay");
    let clock = Date.parse('2026-10-22T10:00:00Z');
    const q = Q.createQuota({ chain: ['main', 'lite'], caps: { main: 2, lite: 3 }, now: () => clock });
    ok(q.state() === 'ok' && q.left() === 5 && q.pick() === 'main', 'a fresh day: the main model reads, 2 + 3 reads left');
    q.count('main'); q.count('main');
    ok(q.pick() === 'lite' && q.state() === 'backup' && q.left() === 3, "once the main model's own allowance is used, the backup reads ('backup'), 3 left");
    q.refused('lite', 'PerMinute');
    ok(q.pick() === null && q.state() === 'busy', 'a per-minute 429 on the backup too: none can read right now ("busy")');
    clock += 61 * 1000;
    ok(q.pick() === 'lite', '... a minute later the backup reads again (a per-minute limit rests a model for a minute, not a day)');
    q.refused('lite', 'PerDay');
    ok(q.pick() === null && q.left() === 0, "a per-day 429 puts it aside for the rest of Google's day");
    clock = Date.parse('2026-10-23T07:05:00Z');
    ok(q.state() === 'ok' && q.left() === 5, 'after midnight Pacific both are back, counts reset');
    q.gone('main');
    ok(q.state() === 'backup' && q.isGone('main'), 'a model Google no longer knows (404) is skipped, and the backup reads');
    q.gone('lite'); ok(q.state() === 'gone', 'every model gone: "gone" (shown as broken)');

    console.log('== R31: main model, then backup, through the real server');
    await start(P + 19, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', GEMINI_MODELS: 'gemini-3.6-flash,gemini-3.5-flash-lite' });
    r = await req(P + 19, 'GET', '/api/config'); let cf = JSON.parse(text(r));
    ok(cf.reader === 'ok' && cf.readsLeft === 520, 'a fresh server: "ok", and about 520 reads left today (20 on gemini-3.6-flash + 500 on gemini-3.5-flash-lite)', JSON.stringify(cf));
    modelLog.length = 0;
    r = await post(P + 19, 'a photo');
    ok(r.status === 200 && r.headers['x-clearbill-reader'] === 'main' && r.headers['x-clearbill-model'] === 'gemini-3.6-flash' && modelLog.join() === 'gemini-3.6-flash', 'a read goes to the main model, and the answer says so');
    limitFor['gemini-3.6-flash'] = 'day'; modelLog.length = 0;
    r = await post(P + 19, 'a photo');
    ok(r.status === 200 && JSON.parse(text(r)).is_hospital_bill === true && r.headers['x-clearbill-reader'] === 'backup' && r.headers['x-clearbill-model'] === 'gemini-3.5-flash-lite', "Google says the main model's free day is spent: the SAME photo is read by the backup, and the answer is marked 'backup'");
    ok(modelLog.join() === 'gemini-3.6-flash,gemini-3.5-flash-lite', 'one call refused, one read (' + modelLog.join() + ')');
    r = await req(P + 19, 'GET', '/api/config'); cf = JSON.parse(text(r));
    ok(cf.reader === 'backup' && cf.readsLeft === 499, '/api/config now says "backup", with about 499 reads left (the main model is not counted any more)', JSON.stringify(cf));
    modelLog.length = 0; r = await post(P + 19, 'a photo');
    ok(r.status === 200 && modelLog.join() === 'gemini-3.5-flash-lite', 'later photos go straight to the backup: the main model is not asked again today');
    limitFor['gemini-3.5-flash-lite'] = 'day';
    r = await post(P + 19, 'quota');
    ok(r.status === 429 && JSON.parse(text(r)).error === 'busy', 'both spent for the day: an honest 429 "busy"');
    r = await req(P + 19, 'GET', '/api/config'); cf = JSON.parse(text(r));
    ok(cf.reader === 'busy' && cf.readsLeft === 0, '... and /api/config says "busy", 0 left, before anyone else tries');
    delete limitFor['gemini-3.6-flash']; delete limitFor['gemini-3.5-flash-lite'];

    await start(P + 20, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', GEMINI_MODELS: 'gemini-3.6-flash,gemini-3.5-flash-lite' });
    limitFor['gemini-3.6-flash'] = 'minute1s'; modelLog.length = 0;
    r = await post(P + 20, 'a photo');
    ok(r.status === 200 && r.headers['x-clearbill-reader'] === 'backup', 'a per-minute 429 on the main model: this photo is read by the backup ...');
    delete limitFor['gemini-3.6-flash']; await sleep(1200); modelLog.length = 0;
    r = await post(P + 20, 'a photo');
    ok(r.status === 200 && r.headers['x-clearbill-reader'] === 'main' && modelLog.join() === 'gemini-3.6-flash', "... and after Google's retry delay the main model reads again (not switched off for the day)");

    await start(P + 21, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', GEMINI_MODEL_CAPS: 'gemini-3.6-flash:2', GEMINI_MODELS: 'gemini-3.6-flash,gemini-3.5-flash-lite' });
    modelLog.length = 0;
    for (let i = 0; i < 3; i++) r = await post(P + 21, 'a photo');
    ok(r.headers['x-clearbill-reader'] === 'backup' && modelLog.join() === 'gemini-3.6-flash,gemini-3.6-flash,gemini-3.5-flash-lite', "the server's own count of each model's allowance switches before Google has to refuse (" + modelLog.join() + ')');

    await start(P + 22, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', GEMINI_MODELS: 'gemini-test-main,gemini-3.5-flash-lite' });
    goneModels.add('gemini-test-main'); modelLog.length = 0;
    r = await post(P + 22, 'a photo');
    ok(r.status === 200 && r.headers['x-clearbill-reader'] === 'backup' && modelLog.join() === 'gemini-test-main,gemini-3.5-flash-lite', 'if Google no longer knows the main model (404), the backup reads the photo');
    goneModels.clear();

    await start(P + 23, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', GEMINI_MODELS: 'gemma-test' });
    r = await post(P + 23, 'a photo');
    ok(r.status === 200 && lastGenCfg && lastGenCfg.response_mime_type === undefined && lastGenCfg.temperature === 0, 'a Gemma model is asked without JSON mode (it has none); the answer is still checked as JSON');
    r = await post(P + 23, 'badjson'); ok(r.status === 502, '... and a broken answer from it is still a plain 502');

    await start(P + 26, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000' });
    r = await req(P + 26, 'GET', '/api/config'); cf = JSON.parse(text(r));
    ok(cf.reader === 'ok' && cf.readsLeft === 20 + Q.BACKUP_MODELS.reduce((n, m) => n + (Q.FREE_PER_DAY[m] || 20), 0), 'the default service: about ' + cf.readsLeft + " reads left today — gemini-3.6-flash's own 20 a day, not the old 600");
    for (let i = 0; i < 20; i++) await post(P + 26, 'a photo');
    r = await req(P + 26, 'GET', '/api/config'); cf = JSON.parse(text(r));
    if (!Q.BACKUP_MODELS.length) ok(cf.reader === 'busy' && cf.readsLeft === 0, 'after 20 reads the page is told "busy" before anyone tries (it used to say "ok" until 600)');
    console.log('== R31: a key whose project has no credit (402) is "broken", and the owner is told');
    await start(P + 25, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '100000', GEMINI_MODELS: 'gemini-3.6-flash,gemini-3.5-flash-lite' });
    modelLog.length = 0; r = await post(P + 25, 'prepaid');
    ok(r.status === 502 && JSON.parse(text(r)).error === 'broken' && !/prepayment/.test(text(r)), 'Google answers 402 ("prepayment credits are depleted"): "broken", so the page offers the own-key route; Google\'s text is not passed on');
    ok(modelLog.length === 1, 'a 402 is about the whole key, so the backup is not tried (' + modelLog.join() + ')');
    modelsStatus = 200; r = await req(P + 25, 'GET', '/api/health');
    ok(r.status === 503 && JSON.parse(text(r)).reader === 'broken', 'health answers 503 even though the key check (model metadata) still succeeds, so the uptime alert fires');
    r = await post(P + 25, 'a photo'); r = await req(P + 25, 'GET', '/api/config');
    ok(JSON.parse(text(r)).reader === 'ok', 'a photo actually read clears it');
    await start(P + 24, { ...common, RATE_MAX_PER_IP: '1000', DAILY_CAP: '3' });
    r = await req(P + 24, 'GET', '/api/config'); ok(JSON.parse(text(r)).readsLeft === 3, "reads left never shows more than this server's own DAILY_CAP ceiling");

    console.log('== R16: /api/health for the uptime check');
    modelsStatus = 200; const m0 = modelsCalls;
    r = await req(P + 9, 'GET', '/api/health'); const r2h = await req(P + 9, 'GET', '/api/health');
    ok(r.status === 200 && JSON.parse(text(r)).ok === true && JSON.parse(text(r)).reader === 'ok', 'a working reader: 200 {"ok":true}');
    ok(modelsCalls - m0 === 1 && r2h.status === 200, 'the key check is made once and then reused for 5 minutes (one free metadata call, no photo, no generation quota)');
    await start(P + 17, { ...common, GEMINI_MODELS: 'gemini-3.6-flash' });
    modelsStatus = 404;
    r = await req(P + 17, 'GET', '/api/health');
    ok(r.status === 503 && JSON.parse(text(r)).reader === 'broken', 'with a single model: if Google says it does not exist (retired), health answers 503 "broken", so the uptime alert fires');
    r = await req(P + 17, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'broken', '...and the page is told too');
    await start(P + 18, { ...common, GEMINI_MODELS: 'gemini-3.6-flash,gemini-3.5-flash-lite' });
    r = await req(P + 18, 'GET', '/api/health');
    ok(r.status === 503 && JSON.parse(text(r)).ok === false, 'R31: with the default chain, a retired main model still makes health answer 503, so the owner is told ...');
    r = await req(P + 18, 'GET', '/api/config'); ok(JSON.parse(text(r)).reader === 'backup', '... while the page is told the backup reader is reading ("backup"), not that reading is broken');
    modelsStatus = 200;
    r = await req(P + 3, 'GET', '/api/health'); ok(r.status === 503 && JSON.parse(text(r)).reader === 'off', 'with no server key, health answers 503 "off"');
    ok(/no-store/.test(r.headers['cache-control'] || ''), 'health answers are never cached');
  } finally {
    servers.forEach(s => s.kill()); mock.close();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); servers.forEach(s => s.kill()); process.exit(2); });
