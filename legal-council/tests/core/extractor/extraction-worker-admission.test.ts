import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MiB = 1024 * 1024;
const text = 'fixture text';
const children: TestChild[] = [];

class TestChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  kill = vi.fn(() => true);

  constructor() {
    super();
    children.push(this);
  }

  reply() {
    const body = Buffer.from(text, 'utf16le');
    const header = Buffer.from([1, 255, 255, 255, 255, 0, 0, 0, 0]);
    header.writeUInt32LE(body.length, 5);
    this.stdout.write(Buffer.concat([header, body]));
  }

  close() {
    this.reply();
    this.emit('close', 0);
  }
}

let run: typeof import('../../../src/core/extractor/extraction-worker.js').runExtractionWorker;

function submit(retainedBytes?: number, timeoutMs = 1_000) {
  const data = new Uint8Array([1, 2, 3]);
  if (retainedBytes !== undefined) {
    // Simulate a view of a larger backing buffer without allocating a large fixture.
    Object.defineProperty(data.buffer, 'byteLength', { value: retainedBytes });
  }
  return run({ source: '', workerData: {}, data, timeoutMs, label: 'TEST' });
}

async function drainRemainingChildren() {
  for (let index = 1; index < children.length; index++) {
    children[index].close();
    await vi.advanceTimersByTimeAsync(0);
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  children.length = 0;
  vi.resetModules();
  vi.doMock('node:child_process', () => ({ spawn: () => new TestChild() }));
  ({ runExtractionWorker: run } = await import('../../../src/core/extractor/extraction-worker.js'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock('node:child_process');
});

describe('extraction child admission', () => {
  it('rejects excess waiting jobs and holds a slot until the child and pipes close', async () => {
    const admitted = Array.from({ length: 10 }, () => submit());
    const allDone = Promise.all(admitted);
    await expect(submit()).rejects.toMatchObject({ code: 'EXTRACTION_QUEUE_FULL' });
    expect(children).toHaveLength(2);

    const observedFinish = vi.fn();
    void admitted[0].then(observedFinish);
    children[0].reply();
    children[0].emit('exit', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(observedFinish).not.toHaveBeenCalled();
    expect(children).toHaveLength(2);
    await expect(submit()).rejects.toMatchObject({ code: 'EXTRACTION_QUEUE_FULL' });

    children[0].emit('close', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(observedFinish).toHaveBeenCalledWith({ text });
    expect(children).toHaveLength(3);

    const replacement = submit();
    await drainRemainingChildren();
    await expect(allDone).resolves.toHaveLength(10);
    await expect(replacement).resolves.toEqual({ text });
  });

  it('charges backing-buffer bytes while waiting and returns that capacity on handoff', async () => {
    const active = [submit(), submit()];
    const queued = [submit(50 * MiB), submit(50 * MiB)];
    const allDone = Promise.all([...active, ...queued]);
    await expect(submit()).rejects.toMatchObject({ code: 'EXTRACTION_QUEUE_FULL' });
    expect(children).toHaveLength(2);

    children[0].close();
    await vi.advanceTimersByTimeAsync(0);
    expect(children).toHaveLength(3);
    await expect(submit(50 * MiB + 1)).rejects.toMatchObject({ code: 'EXTRACTION_QUEUE_FULL' });
    const replacement = submit(50 * MiB);
    await drainRemainingChildren();
    await expect(allDone).resolves.toHaveLength(4);
    await expect(replacement).resolves.toEqual({ text });
  });

  it('rejects a truncated reply even when the child exits successfully', async () => {
    const rejected = expect(submit()).rejects.toThrow('invalid result');
    await vi.advanceTimersByTimeAsync(0);
    children[0].stdout.write(Buffer.from([1, 255, 255, 255, 255, 2, 0, 0, 0]));
    children[0].emit('close', 0);
    await rejected;
  });

  it('kills a child that exceeds the reply budget', async () => {
    const rejected = expect(submit()).rejects.toThrow('invalid result');
    await vi.advanceTimersByTimeAsync(0);
    const child = children[0];
    const chunk = Buffer.alloc(MiB);
    for (let index = 0; index < 50 && !child.kill.mock.calls.length; index++) {
      child.stdout.write(chunk);
    }
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', null);
    await rejected;
  });

  it('starts the timeout after queueing and does not reuse a timed-out slot before close', async () => {
    const timedOut = expect(submit(undefined, 100)).rejects.toThrow(
      'TEST extraction took too long',
    );
    const active = submit();
    const queued = submit(undefined, 100);
    await vi.advanceTimersByTimeAsync(200);
    expect(children).toHaveLength(2);
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');

    children[0].emit('close', null);
    await timedOut;
    await vi.advanceTimersByTimeAsync(0);
    expect(children).toHaveLength(3);
    children[1].close();
    children[2].close();
    await expect(Promise.all([active, queued])).resolves.toEqual([{ text }, { text }]);
  });
});
