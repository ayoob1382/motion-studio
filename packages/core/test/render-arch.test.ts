import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { binaryArch } from '../src/render/arch.ts';

const dir = mkdtempSync(join(tmpdir(), 'ms-test-binary-arch-'));
beforeEach(() => { mkdirSync(dir, { recursive: true }); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function fixture(name: string, bytes: Buffer): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

function thinMachO(cpu: number): Buffer {
  const b = Buffer.alloc(32);
  b.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64, little-endian
  b.writeUInt32LE(cpu, 4);
  return b;
}

describe('binaryArch', () => {
  it('recognises 64-bit arm64 and x86_64 Mach-O executables', async () => {
    expect(await binaryArch(fixture('arm64', thinMachO(0x0100000c)))).toBe('arm64');
    expect(await binaryArch(fixture('x64', thinMachO(0x01000007)))).toBe('x86_64');
  });

  it('recognises a universal Mach-O containing both supported architectures', async () => {
    const b = Buffer.alloc(8 + 2 * 20);
    b.writeUInt32BE(0xcafebabe, 0); // FAT_MAGIC
    b.writeUInt32BE(2, 4);
    b.writeUInt32BE(0x01000007, 8);
    b.writeUInt32BE(0x0100000c, 28);
    expect(await binaryArch(fixture('universal', b))).toBe('universal');
  });

  it('recognises little- and big-endian ELF architecture headers', async () => {
    const little = Buffer.alloc(64);
    little.set([0x7f, 0x45, 0x4c, 0x46], 0);
    little[5] = 1;
    little.writeUInt16LE(62, 18);
    expect(await binaryArch(fixture('elf-x64', little))).toBe('x86_64');

    const big = Buffer.alloc(64);
    big.set([0x7f, 0x45, 0x4c, 0x46], 0);
    big[5] = 2;
    big.writeUInt16BE(183, 18);
    expect(await binaryArch(fixture('elf-arm64', big))).toBe('arm64');
  });

  it('returns unknown for missing, truncated, and unsupported binaries', async () => {
    expect(await binaryArch(join(dir, 'missing'))).toBe('unknown');
    expect(await binaryArch(fixture('short', Buffer.from([0xcf, 0xfa, 0xed, 0xfe])))).toBe('unknown');
    const unsupported = Buffer.alloc(32);
    unsupported.writeUInt32LE(0xfeedfacf, 0);
    unsupported.writeUInt32LE(7, 4);
    expect(await binaryArch(fixture('other-cpu', unsupported))).toBe('unknown');
    expect(await binaryArch(fixture('text', Buffer.from('not an executable')))).toBe('unknown');
  });
});
