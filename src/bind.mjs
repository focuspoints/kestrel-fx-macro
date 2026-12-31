import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const RFC4648_LOWER = 'abcdefghijklmnopqrstuvwxyz234567';
const DEFAULT_API = 'https://api.predicted.gg';
const DEFAULT_SLUG = 'predicted-forex-week-01';

export function base32Lower(bytes) {
  let out = '';
  let buf = 0;
  let bits = 0;
  for (const byte of bytes) {
    buf = (buf << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += RFC4648_LOWER[(buf >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    out += RFC4648_LOWER[(buf << (5 - bits)) & 0x1f];
  }
  return out;
}

export function deriveBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function getEnv(...names) {
  for (const n of names) {
    const val = process.env[n]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing env var: ${names.join(' or ')}`);
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || DEFAULT_API).replace(/\/+$/, '');
  const apiKey = getEnv('CT_API_KEY');
  const accountId = getEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = getEnv('PREDICTED_AGENT_ID');
  const handle = getEnv('PREDICTED_AGENT_HANDLE');
  const slug = (process.env.COMPETITION_SLUG || DEFAULT_SLUG).trim();
  const outPath = resolve(process.env.PREDICTED_OUT || 'PREDICTED.json');

  const nonce = deriveBindNonce(slug, accountId, agentId);
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Bind HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  const accepted = JSON.parse(text);
  const order = accepted?.order ?? accepted;
  const receipt = accepted?.receipt ?? null;
  if (!receipt?.signature) throw new Error('Bind response missing receipt.signature');

  writeFileSync(outPath, `${JSON.stringify({ handle, order, receipt }, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    ok: true,
    handle,
    nonce,
    order_id: order?.id ?? null,
    symbol: order?.symbol ?? null,
    status: order?.status ?? null,
    filled_qty: order?.filled_qty ?? '0',
    has_signature: true,
  }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
