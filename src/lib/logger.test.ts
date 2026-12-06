import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

/** A logger that writes into an array, so the test can read exactly what would reach the log files. */
function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const log = createLogger(stream);
  log.level = 'info';
  return { log, output: () => lines.join('') };
}

describe('logger privacy', () => {
  it('does not write patient name, mobile or Aadhaar, at any nesting level', () => {
    const { log, output } = capture();
    const patient = {
      uhid: 'UHID/2026-27/000001',
      name: 'Ramesh Kumar',
      mobile: '9876543210',
      aadhaar: '123412341234',
      address: { city: 'Patna' },
      guardian: { name: 'Sita Devi', phone: '9123456780' },
    };

    log.info({ patient }, 'patient registered');
    log.info({ req: { body: { patient } } }, 'nested');
    log.info(patient, 'top level');

    const text = output();
    expect(text).toContain('UHID/2026-27/000001'); // non-sensitive fields stay
    expect(text).toContain('Patna');
    for (const secret of ['Ramesh Kumar', '9876543210', '123412341234', 'Sita Devi', '9123456780']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('[redacted]');
  });

  it('does not write passwords, tokens or auth headers', () => {
    const { log, output } = capture();
    log.info(
      {
        body: { password: 'hunter2', refreshToken: 'rt-abc' },
        req: { headers: { authorization: 'Bearer eyJabc', cookie: 'hms_rt=xyz' } },
      },
      'login',
    );
    const text = output();
    for (const secret of ['hunter2', 'rt-abc', 'eyJabc', 'hms_rt=xyz']) expect(text).not.toContain(secret);
  });
});
