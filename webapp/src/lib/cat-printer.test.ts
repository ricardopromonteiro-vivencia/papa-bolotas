import { describe, it, expect } from 'vitest';
import { crc8, catFrame, buildCatJob, packRows, isCatPrinterName, CAT_DOTS, CAT_BYTES_PER_ROW, CAT_ENERGY } from './cat-printer';
import { resolveProtocol } from './thermal-printer';

describe('cat printer protocol', () => {
  it('computes the CRC-8 used by the printers', () => {
    expect(crc8([0x32])).toBe(0x9e);
    expect(crc8([0x00])).toBe(0x00);
  });

  it('builds frames exactly like the vendor protocol (set quality example)', () => {
    expect(Array.from(catFrame(0xa4, [0x32]))).toEqual([0x51, 0x78, 0xa4, 0x00, 0x01, 0x00, 0x32, 0x9e, 0xff]);
  });

  it('packs pixels with the leftmost dot in the least significant bit', () => {
    const rgba = new Uint8ClampedArray(CAT_DOTS * 4).fill(255); // linha toda branca
    const black = (x: number) => { rgba[x * 4] = 0; rgba[x * 4 + 1] = 0; rgba[x * 4 + 2] = 0; };
    black(0);
    black(9);
    black(383);
    const [row] = packRows(rgba, 1);
    expect(row).toHaveLength(CAT_BYTES_PER_ROW);
    expect(row![0]).toBe(0b00000001);
    expect(row![1]).toBe(0b00000010);
    expect(row![47]).toBe(0b10000000);
    expect(row!.reduce((n, b) => n + b.toString(2).split('1').length - 1, 0)).toBe(3);
  });

  it('treats transparent pixels as white', () => {
    const rgba = new Uint8ClampedArray(CAT_DOTS * 4); // tudo transparente (0,0,0,0)
    expect(packRows(rgba, 1)[0]!.every(b => b === 0)).toBe(true);
  });

  it('builds a complete job: setup, rows, blank tail, end', () => {
    const row = new Uint8Array(CAT_BYTES_PER_ROW).fill(0xff);
    const job = buildCatJob([row, row], { energy: CAT_ENERGY.dark, leadRows: 1, tailRows: 2 });
    const frames: number[][] = [];
    for (let i = 0; i < job.length; ) {
      expect(job[i]).toBe(0x51);
      expect(job[i + 1]).toBe(0x78);
      const len = job[i + 4]! | (job[i + 5]! << 8);
      const end = i + 6 + len + 2;
      expect(job[end - 1]).toBe(0xff);
      expect(job[end - 2]).toBe(crc8(Array.from(job.slice(i + 6, i + 6 + len))));
      frames.push(Array.from(job.slice(i, end)));
      i = end;
    }
    const commands = frames.map(f => f[2]);
    expect(commands.slice(0, 6)).toEqual([0xa4, 0xbd, 0xaf, 0xbe, 0xa9, 0xa6]);
    expect(commands.filter(c => c === 0xa2)).toHaveLength(1 + 2 + 2); // início + imagem + fim
    expect(commands.slice(-2)).toEqual([0xa6, 0xbd]);
    // energia "escura" = 0x8000, pequeno-endian
    expect(frames[2]!.slice(6, 8)).toEqual([0x00, 0x80]);
  });

  it('recognises cat printers by name, but not ESC/POS ones or the incompatible MXW01', () => {
    expect(isCatPrinterName('MX11')).toBe(true);
    expect(isCatPrinterName('MX10')).toBe(true);
    expect(isCatPrinterName('GB02')).toBe(true);
    expect(isCatPrinterName('PT-210')).toBe(false);
    expect(isCatPrinterName('MXW01')).toBe(false);
    expect(isCatPrinterName(undefined)).toBe(false);
  });

  it('chooses the protocol automatically unless the user forces one', () => {
    expect(resolveProtocol('auto', 'MX11')).toBe('cat');
    expect(resolveProtocol('auto', 'PT-210')).toBe('escpos');
    expect(resolveProtocol('escpos', 'MX11')).toBe('escpos');
    expect(resolveProtocol('cat', 'PT-210')).toBe('cat');
  });
});