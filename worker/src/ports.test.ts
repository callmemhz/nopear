import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseLsofOutput, parseSsOutput } from './ports';

describe('ports parser', () => {
  it('parses Linux ss -tlnpH output and filters ssh/dns', () => {
    const sample = [
      'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*',
      'LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=123,fd=20))',
      'LISTEN 0 511 [::1]:5173 [::]:* users:(("node",pid=123,fd=21))',
      'LISTEN 0 128 *:3000 *:* users:(("python3",pid=456,fd=4))',
      'LISTEN 0 128 127.0.0.53%lo:53 0.0.0.0:*',
    ].join('\n');
    assert.deepEqual(parseSsOutput(sample), [
      { port: 3000, process: 'python3' },
      { port: 5173, process: 'node' },
    ]);
  });

  it('parses macOS lsof output', () => {
    const sample = [
      'COMMAND   PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
      'node    12345 zhaohe   22u  IPv4 0x1234      0t0  TCP 127.0.0.1:5173 (LISTEN)',
      'Python  23456 zhaohe    4u  IPv6 0x5678      0t0  TCP *:8000 (LISTEN)',
      'mDNSRes   100   root   10u  IPv4 0x9999      0t0  TCP *:5353 (LISTEN)',
    ].join('\n');
    assert.deepEqual(parseLsofOutput(sample), [
      { port: 5173, process: 'node' },
      { port: 8000, process: 'Python' },
    ]);
  });
});
