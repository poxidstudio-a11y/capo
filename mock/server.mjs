// Server tiruan Apps Script untuk tes lokal: menjalankan gas/Code.gs asli lewat simulator.
// Jalankan: npm run mock  → URL: http://localhost:8787/exec  token: test-token
import http from 'node:http';
import { createGas } from './gas-sim.mjs';

const PORT = Number(process.env.PORT || 8787);
const gas = createGas({ token: 'test-token' });
const delay = Number(process.env.DELAY_MS || 300); // tiru latensi Apps Script

http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'GET' && req.url.startsWith('/__dump')) {
    const out = {};
    for (const [name, sh] of gas.ss.sheets) out[name] = sh.data;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify(out, null, 1));
  }
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify(gas.doGet()));
  }
  if (req.method !== 'POST') { res.statusCode = 405; return res.end(); }
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => setTimeout(() => {
    let out;
    try { out = gas.post(body); } catch (e) { out = { ok: false, error: String(e.message) }; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(out));
  }, delay));
}).listen(PORT, () => console.log(`Mock Capo API: http://localhost:${PORT}/exec (token: test-token)`));
