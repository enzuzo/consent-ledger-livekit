import { createHash, createHmac, randomUUID } from 'node:crypto';

// Read-only access to the recordings bucket for the application: short-lived links to recordings, and a
// listing for the operator. It signs requests with AWS Signature Version 4 in the query string,
// which S3 and S3-compatible providers accept, so no AWS SDK is needed. It never writes or deletes.

/** Where the bucket is and a key that can read it (s3:GetObject, s3:ListBucket on the prefix). */
export type BucketReader = {
  bucket: string;
  /** Empty for AWS; otherwise the provider's https:// endpoint (path-style addressing). */
  endpoint: string;
  /** AWS region; for other providers the region they ask for, or empty for us-east-1. */
  region: string;
  accessKey: string;
  secret: string;
};

/** Where this application asks LiveKit to write recordings. Only keys under it are ever signed. */
export const RECORDING_PREFIX = 'consent-ledger-demo/';

export type BucketObject = { key: string; size: number; lastModified: string };

// RFC 3986 encoding, as SigV4 requires: everything but unreserved characters.
function encode(value: string, keepSlash = false): string {
  return [...value].map((char) => {
    if (/[A-Za-z0-9\-_.~]/.test(char) || (keepSlash && char === '/')) return char;
    return [...Buffer.from(char, 'utf8')].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');
  }).join('');
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value, 'utf8').digest();

/**
 * The address of an object (or, with key '', of the bucket) for this reader. AWS buckets use
 * virtual-hosted addresses, except names with dots, which AWS's certificates do not cover.
 */
export function objectUrl(reader: BucketReader, key: string): URL {
  const path = encode(key, true);
  if (reader.endpoint) return new URL(`${reader.endpoint.replace(/\/$/, '')}/${encode(reader.bucket)}/${path}`);
  const region = reader.region || 'us-east-1';
  if (reader.bucket.includes('.')) return new URL(`https://s3.${region}.amazonaws.com/${encode(reader.bucket)}/${path}`);
  return new URL(`https://${reader.bucket}.s3.${region}.amazonaws.com/${path}`);
}

/**
 * A GET request signed in its query string, valid for `seconds`. `query` adds request parameters,
 * such as a listing's. `now` and `host` are for tests against AWS's published example.
 */
export function presign(
  reader: BucketReader,
  url: URL,
  seconds: number,
  query: Record<string, string> = {},
  now: Date = new Date(),
): string {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 604_800) throw new RangeError('Links last 1 second to 7 days.');
  const region = reader.region || 'us-east-1';
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const params: Record<string, string> = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${reader.accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(seconds),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(params).sort()
    .map((name) => `${encode(name)}=${encode(params[name])}`).join('&');
  const canonicalRequest = ['GET', url.pathname, canonicalQuery, `host:${url.host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${reader.secret}`, day), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex');
  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** A link to one recording, valid for `seconds`. Only keys under the application's prefix are signed. */
export function recordingLink(reader: BucketReader, key: string, seconds = 300): string {
  if (!key.startsWith(RECORDING_PREFIX) || key.includes('..')) throw new RangeError('Not a recording of this application.');
  return presign(reader, objectUrl(reader, key), seconds);
}

function unescapeXml(value: string): string {
  return value.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-fA-F]+);/g, (entity, name: string) => {
    if (name.startsWith('#')) {
      const code = name[1] === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' } as Record<string, string>)[name];
  });
}

export type BucketListing = {
  /** Oldest first. */
  objects: BucketObject[];
  /** More objects exist than `maxPages` pages hold; only the first ones are listed. */
  truncated: boolean;
};

/** Objects under the application's prefix, following the bucket's pages (1,000 objects each) up to `maxPages`. */
export async function listRecordings(reader: BucketReader, options: { timeoutMs?: number; maxPages?: number } = {}): Promise<BucketListing> {
  const objects: BucketObject[] = [];
  const maxPages = options.maxPages ?? 100;
  let truncated = false;
  let token: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page === maxPages) {
      truncated = true;
      break;
    }
    const query: Record<string, string> = { 'list-type': '2', prefix: RECORDING_PREFIX, ...(token ? { 'continuation-token': token } : {}) };
    const response = await fetch(presign(reader, objectUrl(reader, ''), 60, query), { signal: AbortSignal.timeout(options.timeoutMs ?? 15_000) });
    const body = await response.text();
    if (!response.ok) {
      const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1];
      throw new BucketError(response.status, code);
    }
    for (const [, item] of body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = /<Key>([^<]*)<\/Key>/.exec(item)?.[1];
      if (key === undefined) continue;
      objects.push({
        key: unescapeXml(key),
        size: Number(/<Size>(\d+)<\/Size>/.exec(item)?.[1] ?? 0),
        lastModified: /<LastModified>([^<]+)<\/LastModified>/.exec(item)?.[1] ?? '',
      });
    }
    const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(body)?.[1];
    if (!/<IsTruncated>true<\/IsTruncated>/.test(body) || !next) break;
    token = unescapeXml(next);
  }
  return { objects: objects.sort((a, b) => a.lastModified.localeCompare(b.lastModified)), truncated };
}

/**
 * Checks that the key may read objects, not only list them, without downloading anything: it asks
 * for a file that does not exist. A key that may read is told it does not exist (404); one that
 * may not is refused (403), which throws a BucketError.
 */
export async function checkReadAccess(reader: BucketReader, options: { timeoutMs?: number } = {}): Promise<void> {
  const url = presign(reader, objectUrl(reader, `${RECORDING_PREFIX}preflight-${randomUUID()}.mp4`), 60);
  const response = await fetch(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 15_000) });
  const body = await response.text();
  if (response.status === 404) return;
  const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1];
  throw new BucketError(response.status, response.ok ? 'UnexpectedObject' : code);
}

/** The bucket refused or failed a request. Holds only the status and the provider's error code. */
export class BucketError extends Error {
  constructor(readonly status: number, readonly code: string | undefined) {
    super(`The bucket answered ${status}${code ? ` (${code})` : ''}.`);
    this.name = 'BucketError';
  }
}
