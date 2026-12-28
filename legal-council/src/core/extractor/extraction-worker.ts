import { spawn } from 'node:child_process';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTRACTION_CHILD_SOURCE } from './extraction-child-source.js';

const MB = 1024 * 1024;

/** Threshold for terminating a worker after a memory sample. */
const WORKER_MEMORY_BYTES = 1024 * MB;

/** How often the watchdog samples a worker's memory. */
const MEMORY_POLL_MS = 20;

const MAX_CONCURRENT_EXTRACTIONS = 2;
const MAX_QUEUED_EXTRACTIONS = 8;
// Leave room for two maximum-size uploads while bounding retained worker inputs.
const MAX_QUEUED_BYTES = 100 * MB;
// Room for 20 million PDF text characters plus page separators, or 20 MiB of DOCX XML.
const MAX_REPLY_CHARS = 21 * MB;
const REPLY_HEADER_BYTES = 9;
const MAX_ERROR_CHARS = 4096;
const MAX_REPLY_BYTES = REPLY_HEADER_BYTES + 2 * MAX_REPLY_CHARS;

export const DEFAULT_EXTRACTION_TIMEOUT_MS = 60_000;

/** Working folder of a job without packagesDir: it holds only this module's code. */
const CODE_DIR = fileURLToPath(new URL('.', import.meta.url));

interface ExtractionText {
  text: string;
  pageCount?: number;
  /** Set when a reader of the document may not see some of the text. */
  possiblyInvisible?: true;
}

interface ExtractionWorkerJob {
  /** Worker code evaluated from a string, so the same code runs from src/ and dist/. */
  source: string;
  workerData: Record<string, unknown>;
  /** The only folder the parser may read: the packages it loads. None when omitted. */
  packagesDir?: string;
  /** The document bytes, sent over the child's stdin. */
  data: Uint8Array;
  timeoutMs: number;
  /** Names the format in error messages, e.g. 'PDF'. */
  label: string;
}

/** The node_modules folder that holds a resolved package file and the packages it depends on. */
export function packagesDirOf(resolvedFile: string): string {
  const folder = `${sep}node_modules${sep}`;
  const index = resolvedFile.lastIndexOf(folder);
  if (index === -1) {
    throw new Error(
      `Document parsing is unavailable: ${resolvedFile} is not inside a node_modules folder`,
    );
  }
  return resolvedFile.slice(0, index + folder.length);
}

let running = 0;
let queuedBytes = 0;
const waiting: Array<{ bytes: number; start: () => void }> = [];

async function acquireSlot(bytes: number): Promise<void> {
  if (running < MAX_CONCURRENT_EXTRACTIONS) {
    running++;
    return;
  }
  if (waiting.length >= MAX_QUEUED_EXTRACTIONS || bytes > MAX_QUEUED_BYTES - queuedBytes) {
    throw Object.assign(new Error('Document extraction is busy. Try again shortly.'), {
      code: 'EXTRACTION_QUEUE_FULL',
    });
  }
  queuedBytes += bytes;
  await new Promise<void>((start) => waiting.push({ bytes, start }));
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) {
    // Hand off the slot without making it available to new arrivals.
    queuedBytes -= next.bytes;
    next.start();
  } else {
    running--;
  }
}

/** The deadline starts after queueing. The slot stays occupied until the child and pipes close. */
export async function runExtractionWorker(job: ExtractionWorkerJob): Promise<ExtractionText> {
  if (job.data.byteLength > MAX_QUEUED_BYTES) {
    throw new Error(`${job.label} extraction input is too large`);
  }
  // A view retains the entire buffer, even when it exposes only a few bytes.
  await acquireSlot(job.data.buffer.byteLength);
  try {
    return await runChild(job);
  } finally {
    releaseSlot();
  }
}

/**
 * A parser exploited by a hostile document gets no file writes, programs or native addons, and
 * reads only packagesDir. Node's permission model does not cover the network on Node 22 and 24.
 */
function childArguments(job: ExtractionWorkerJob): string[] {
  const permissions = ['--permission'];
  if (job.packagesDir) permissions.push(`--allow-fs-read=${job.packagesDir}`);
  const metadata = JSON.stringify({
    source: job.source,
    workerData: job.workerData,
    bytes: job.data.byteLength,
    label: job.label,
    memoryLimit: WORKER_MEMORY_BYTES,
    pollMs: MEMORY_POLL_MS,
    maxTextChars: MAX_REPLY_CHARS,
    maxErrorChars: MAX_ERROR_CHARS,
    // The parser thread gets the child's permissions without the right to start workers.
    workerExecArgv: permissions,
  });
  return [...permissions, '--allow-worker', '--eval', EXTRACTION_CHILD_SOURCE, '--', metadata];
}

function runChild(job: ExtractionWorkerJob): Promise<ExtractionText> {
  const child = spawn(process.execPath, childArguments(job), {
    // A worker started with its own permission flags may also read its working folder.
    cwd: job.packagesDir ?? CODE_DIR,
    // Node otherwise forwards NODE_V8_COVERAGE even with an explicit empty environment.
    env: { NODE_V8_COVERAGE: undefined },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    const stopped = () => new Error(`${job.label} extraction stopped`);
    const invalid = () => new Error(`${job.label} extraction returned an invalid result`);
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      chunks.length = 0;
      child.kill('SIGKILL');
      child.stdin.destroy();
      child.stdout.destroy();
    };
    const timer = setTimeout(() => {
      const seconds = job.timeoutMs / 1000;
      stop(new Error(`${job.label} extraction took too long (over ${seconds} s)`));
    }, job.timeoutMs);
    child.on('error', () => stop(stopped()));
    child.stdin.on('error', () => stop(stopped()));
    child.stdout.on('error', () => stop(stopped()));
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > MAX_REPLY_BYTES) stop(invalid());
      else chunks.push(chunk);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (failure || code !== 0) return reject(failure ?? stopped());
      const reply = decodeReply(chunks, bytes);
      if (!reply) return reject(invalid());
      if (reply instanceof Error) return reject(reply);
      resolve(reply);
    });
    // Keep the pipe open so EOF tells the child the parent has gone away.
    child.stdin.write(job.data);
  });
}

function decodeReply(chunks: Buffer[], bytes: number): ExtractionText | Error | undefined {
  const bodyBytes = bytes - REPLY_HEADER_BYTES;
  if (bodyBytes < 0 || bodyBytes % 2) return;
  // One frame: status byte, page count (all ones if absent), body byte length, then UTF-16LE.
  const reply = Buffer.concat(chunks, bytes);
  if (reply.readUInt32LE(5) !== bodyBytes) return;
  if (reply[0] === 0 && bodyBytes <= 2 * MAX_ERROR_CHARS) {
    return new Error(reply.toString('utf16le', REPLY_HEADER_BYTES));
  }
  if (reply[0] !== 1 && reply[0] !== 2) return;
  const text = reply.toString('utf16le', REPLY_HEADER_BYTES);
  const pageCount = reply.readUInt32LE(1);
  return {
    text,
    ...(pageCount !== 0xffffffff && { pageCount }),
    ...(reply[0] === 2 && { possiblyInvisible: true }),
  };
}
