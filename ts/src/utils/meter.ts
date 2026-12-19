/**
 * Streaming length and SHA-256 meter. Passes bytes through unchanged while
 * counting them, and fails the stream at the end unless both the byte count
 * and the digest equal the expected values. Used wherever a file arrives as a
 * stream (a local archive, a download) so that a truncated, padded or
 * altered file is rejected before anything reads it.
 */

import { createHash } from "node:crypto";
import { Transform } from "node:stream";

export interface ExpectedBytes {
  bytes: number;
  sha256: string;
}

export function digestMeter(expected: ExpectedBytes, label: string): Transform {
  const hash = createHash("sha256");
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > expected.bytes)
        return done(Error(`${label}超出清单登记的长度`));
      hash.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      if (size !== expected.bytes)
        return done(Error(`${label}长度与清单不符（可能被截断）`));
      if (hash.digest("hex") !== expected.sha256)
        return done(Error(`${label}摘要与清单不符`));
      done();
    },
  });
}
