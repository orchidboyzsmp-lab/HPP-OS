// Backblaze B2 (S3-style) signed links, no extra packages.
const crypto = require('crypto');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
function sign({ method, host, path, key, secret, region = 'auto', date = new Date(), expires = 3600 }) {
  const t = date.toISOString().replace(/[-:]|\.\d{3}/g, ''), day = t.slice(0, 8), scope = `${day}/${region}/s3/aws4_request`;
  const q = { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': key + '/' + scope, 'X-Amz-Date': t, 'X-Amz-Expires': String(expires), 'X-Amz-SignedHeaders': 'host' };
  const query = Object.keys(q).sort().map(k => enc(k) + '=' + enc(q[k])).join('&');
  const canon = [method, path, query, 'host:' + host, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const text = ['AWS4-HMAC-SHA256', t, scope, crypto.createHash('sha256').update(canon).digest('hex')].join('\n');
  const k = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac('AWS4' + secret, day), region));
  return `https://${host}${path}?${query}&X-Amz-Signature=${hmac(k, text).toString('hex')}`;
}
const e = process.env, v = k => (e[k] || '').trim();
const host = v('B2_ENDPOINT').replace(/^https?:\/\//, '').replace(/\/+$/, '');
const on = !!(host && v('B2_KEY_ID') && v('B2_APP_KEY') && v('B2_BUCKET'));
const url = (method, id) => sign({ method, host, path: '/' + v('B2_BUCKET') + '/' + enc(id), key: v('B2_KEY_ID'), secret: v('B2_APP_KEY'), region: host.split('.')[1] });
module.exports = { on, url, sign };
