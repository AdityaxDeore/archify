import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fail } from '../core/index.mjs';

export function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// stableJson builds the whole document as one string, and V8 limits a string
// to about 2^29 characters. A large capture's raw facts can exceed that, which
// surfaces as RangeError: Invalid string length. These chunks join to exactly
// stableJson(value): the top two container levels are written member by
// member, and each deeper value is stringified on its own and re-indented
// (JSON escapes newlines inside strings, so every literal newline is layout).
const SPLIT_DEPTH = 2;
const BATCH = 1 << 20;

export function* stableJsonChunks(value) {
  yield* batched(jsonChunks(value, '', 0, new Set()), BATCH);
  yield '\n';
}

/** Write stableJson(value) to `file` without holding the document as one string. */
export function writeStableJson(file, value) {
  const fd = fs.openSync(file, 'w');
  try {
    for (const chunk of stableJsonChunks(value)) {
      const bytes = Buffer.from(chunk, 'utf8');
      for (let offset = 0; offset < bytes.length;) offset += fs.writeSync(fd, bytes, offset);
    }
  } finally { fs.closeSync(fd); }
}

export function documentDigest(value) {
  const hash = createHash('sha256');
  for (const chunk of stableJsonChunks(value)) hash.update(chunk);
  return hash.digest('hex');
}

function* batched(chunks, size) {
  let pending = [], length = 0;
  for (const chunk of chunks) {
    pending.push(chunk);
    length += chunk.length;
    if (length >= size) { yield pending.join(''); pending = []; length = 0; }
  }
  if (pending.length) yield pending.join('');
}

// Mirrors JSON.stringify's holder handling: toJSON(key), then omission of
// undefined, functions and symbols (null inside arrays).
function serializable(holder, key) {
  const value = holder[key];
  return value !== null && typeof value === 'object' && typeof value.toJSON === 'function' ? value.toJSON(key) : value;
}
const omitted = value => value === undefined || typeof value === 'function' || typeof value === 'symbol';
const container = value => value !== null && typeof value === 'object'
  && !(value instanceof Number || value instanceof String || value instanceof Boolean || value instanceof BigInt)
  && !JSON.isRawJSON?.(value);

function* jsonChunks(value, indent, depth, ancestors) {
  if (depth >= SPLIT_DEPTH || !container(value)) {
    const text = JSON.stringify(value, null, 2);
    yield text === undefined ? String(text) : depth ? text.replaceAll('\n', `\n${indent}`) : text;
    return;
  }
  if (ancestors.has(value)) throw new TypeError('Converting circular structure to JSON');
  ancestors.add(value);
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (!value.length) yield '[]';
    else {
      for (let index = 0; index < value.length; index += 1) {
        const item = serializable(value, String(index));
        yield `${index ? ',' : '['}\n${inner}`;
        if (omitted(item)) yield 'null';
        else yield* jsonChunks(item, inner, depth + 1, ancestors);
      }
      yield `\n${indent}]`;
    }
  } else {
    let first = true;
    for (const key of Object.keys(value)) {
      const item = serializable(value, key);
      if (omitted(item)) continue;
      yield `${first ? '{' : ','}\n${inner}${JSON.stringify(key)}: `;
      first = false;
      yield* jsonChunks(item, inner, depth + 1, ancestors);
    }
    yield first ? '{}' : `\n${indent}}`;
  }
  ancestors.delete(value);
}

export function factsSnapshotId(facts) {
  // Keep the serialization used by captures before readers verified the digest.
  const { snapshotId, ...repository } = facts.repository;
  return documentDigest({ ...facts, repository });
}

export function assertFactsMatch(findings, facts, code, { requireSnapshotId = false } = {}) {
  const expected = findings?.repository?.snapshotId ?? null;
  const actual = facts?.repository?.snapshotId ?? null;
  const mismatchedMetadata = ['root', 'revision', 'language', 'sourceKind', 'baseRevision'].some((key) => {
    const reported = findings?.repository?.[key];
    const captured = facts?.repository?.[key];
    return reported !== undefined && captured !== undefined && captured !== reported;
  });
  const recomputed = actual === null ? null : factsSnapshotId(facts);
  if ((requireSnapshotId && (expected === null || actual === null)) || mismatchedMetadata || expected !== actual || actual !== recomputed) {
    fail(code, 'findings.json and raw-facts.json do not describe the same intact source capture.', {
      evidence: { findings: expected, facts: actual, recomputed }, supportedFixes: ['regenerate both files together and retry'],
    });
  }
}
