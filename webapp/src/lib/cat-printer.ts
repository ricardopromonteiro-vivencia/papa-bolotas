/**
 * Impressoras Bluetooth "cat printer" (MX05–MX11, GB01–GB03, GT01, YT01, PD01...).
 *
 * Não falam ESC/POS: só aceitam imagem. Por isso o talão é desenhado num canvas de 384 pontos de
 * largura, convertido a preto e branco e enviado linha a linha no protocolo próprio destas impressoras
 * (serviço BLE 0xAE30, escrita em 0xAE01).
 *
 * Protocolo (documentado pela comunidade, ver NaitLee/Cat-Printer e kitty-printer, domínio público):
 *   0x51 0x78 <comando> <0x00> <tamanho LE 16 bits> <dados> <CRC-8 dos dados> 0xFF
 * Cada linha da imagem tem 48 bytes (384 pontos), com o ponto mais à esquerda no bit menos significativo.
 */
import type { Ticket } from './ticket';
import { LOGO_URL } from './escpos-image';

export const CAT_DOTS = 384;
export const CAT_BYTES_PER_ROW = CAT_DOTS / 8;
/** Colunas de texto por linha (as mesmas dos talões ESC/POS de 58 mm) */
const COLUMNS = 32;
const CELL = CAT_DOTS / COLUMNS; // 12 pontos por caractere
const FONT_PX = 20;
/** Luminância (0–255) abaixo da qual um ponto fica preto */
const BLACK_THRESHOLD = 150;
/** Fração da largura usada pelo logo */
const LOGO_FRACTION = 0.5;

export type CatDarkness = 'light' | 'normal' | 'dark';

/** Energia de aquecimento (0xAF): mais alto = impressão mais escura */
export const CAT_ENERGY: Record<CatDarkness, number> = { light: 0x3000, normal: 0x5000, dark: 0x8000 };

/** Modelos que usam este protocolo (o MXW01 é diferente e não é suportado) */
export function isCatPrinterName(name: string | undefined): boolean {
  if (!name) return false;
  if (/^MXW01/i.test(name)) return false;
  return /^(MX\d{2}|GB0[123]|GT01|YT01|PD01|MXTP|_ZZ00)/i.test(name.trim());
}

// ── Protocolo ──

const CRC8_TABLE = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    table[i] = crc;
  }
  return table;
})();

export function crc8(data: ArrayLike<number>): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) crc = CRC8_TABLE[(crc ^ data[i]!) & 0xff]!;
  return crc;
}

export function catFrame(command: number, payload: ArrayLike<number>): Uint8Array {
  const body = Array.from(payload);
  return new Uint8Array([0x51, 0x78, command, 0x00, body.length & 0xff, body.length >> 8, ...body, crc8(body), 0xff]);
}

const CMD = {
  bitmap: 0xa2,
  updateDevice: 0xa9,
  dpi: 0xa4,
  lattice: 0xa6,
  speed: 0xbd,
  applyEnergy: 0xbe,
  energy: 0xaf,
} as const;

const LATTICE_START = [0xaa, 0x55, 0x17, 0x38, 0x44, 0x5f, 0x5f, 0x5f, 0x44, 0x38, 0x2c];
const LATTICE_END = [0xaa, 0x55, 0x17, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x17];

/**
 * Monta os bytes de um trabalho de impressão a partir das linhas (48 bytes cada).
 * Acrescenta linhas em branco no fim para o papel avançar até ao talão poder ser rasgado.
 */
export function buildCatJob(
  rows: Uint8Array[],
  options: { energy?: number; speed?: number; leadRows?: number; tailRows?: number } = {}
): Uint8Array {
  const energy = options.energy ?? CAT_ENERGY.normal;
  const speed = options.speed ?? 0x20;
  const blank = new Uint8Array(CAT_BYTES_PER_ROW);
  const frames: Uint8Array[] = [
    catFrame(CMD.dpi, [0x32]),
    catFrame(CMD.speed, [speed]),
    catFrame(CMD.energy, [energy & 0xff, (energy >> 8) & 0xff]),
    catFrame(CMD.applyEnergy, [0x01]),
    catFrame(CMD.updateDevice, [0x00]),
    catFrame(CMD.lattice, LATTICE_START),
  ];
  // Linhas em branco no início: a primeira linha impressa costuma sair mais clara
  for (let i = 0; i < (options.leadRows ?? 8); i++) frames.push(catFrame(CMD.bitmap, blank));
  for (const row of rows) frames.push(catFrame(CMD.bitmap, row));
  for (let i = 0; i < (options.tailRows ?? 96); i++) frames.push(catFrame(CMD.bitmap, blank));
  frames.push(catFrame(CMD.lattice, LATTICE_END), catFrame(CMD.speed, [0x08]));

  const total = frames.reduce((n, f) => n + f.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const f of frames) {
    out.set(f, offset);
    offset += f.length;
  }
  return out;
}

/** Converte uma imagem RGBA de 384 pontos de largura em linhas de 48 bytes (preto = bit a 1). */
export function packRows(rgba: Uint8ClampedArray | Uint8Array, height: number, threshold = BLACK_THRESHOLD): Uint8Array[] {
  const rows: Uint8Array[] = [];
  for (let y = 0; y < height; y++) {
    const row = new Uint8Array(CAT_BYTES_PER_ROW);
    for (let x = 0; x < CAT_DOTS; x++) {
      const i = (y * CAT_DOTS + x) * 4;
      const alpha = rgba[i + 3]! / 255;
      // Transparente conta como branco
      const lum = (0.299 * rgba[i]! + 0.587 * rgba[i + 1]! + 0.114 * rgba[i + 2]!) * alpha + 255 * (1 - alpha);
      if (lum < threshold) row[x >> 3] = row[x >> 3]! | (1 << (x & 7));
    }
    rows.push(row);
  }
  return rows;
}

// ── Desenho do talão ──

type Op =
  | { kind: 'text'; chars: string; align: 'left' | 'center'; scale: 1 | 2; bold: boolean; y: number }
  | { kind: 'logo'; img: HTMLImageElement; w: number; h: number; y: number }
  | { kind: 'rule'; y: number };

function loadLogo(): Promise<HTMLImageElement | null> {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth ? img : null);
    img.onerror = () => resolve(null);
    img.src = LOGO_URL;
  });
}

/** Desenha os talões num canvas e devolve as linhas prontas a enviar. */
export async function rasterizeTickets(tickets: Ticket[], options: { printLogo: boolean }): Promise<Uint8Array[]> {
  const logo = options.printLogo ? await loadLogo() : null;
  const ops: Op[] = [];
  let y = 8;

  tickets.forEach((ticket, index) => {
    if (index > 0) {
      // Separação entre talões: espaço, linha tracejada, espaço
      y += 24;
      ops.push({ kind: 'rule', y });
      y += 56;
    }
    for (const block of ticket.blocks) {
      if (block.kind === 'logo') {
        if (logo) {
          const w = Math.round(CAT_DOTS * LOGO_FRACTION);
          const h = Math.round((logo.naturalHeight * w) / logo.naturalWidth);
          ops.push({ kind: 'logo', img: logo, w, h, y });
          y += h + 8;
          continue;
        }
        if (!block.fallbackText) continue;
      }
      const text = block.kind === 'logo' ? (block.fallbackText ?? '') : block.text;
      const scale = block.kind === 'text' && block.size === 2 ? 2 : 1;
      const bold = block.kind === 'logo' ? true : !!block.bold;
      const align = block.kind === 'logo' ? 'center' : (block.align ?? 'left');
      const lineHeight = Math.round(FONT_PX * 1.25) * scale;
      for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
        ops.push({ kind: 'text', chars: line, align, scale, bold, y });
        y += lineHeight;
      }
    }
  });
  const height = y + 8;

  const canvas = document.createElement('canvas');
  canvas.width = CAT_DOTS;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas indisponível: não é possível preparar o talão para esta impressora');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, CAT_DOTS, height);
  ctx.fillStyle = '#000';
  ctx.strokeStyle = '#000';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';

  for (const op of ops) {
    if (op.kind === 'logo') {
      ctx.drawImage(op.img, Math.round((CAT_DOTS - op.w) / 2), op.y, op.w, op.h);
    } else if (op.kind === 'rule') {
      ctx.lineWidth = 2;
      ctx.setLineDash([10, 8]);
      ctx.beginPath();
      ctx.moveTo(0, op.y);
      ctx.lineTo(CAT_DOTS, op.y);
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      // Cada caractere numa célula fixa: as colunas dos talões ficam alinhadas
      const cell = CELL * op.scale;
      const chars = Array.from(op.chars.slice(0, COLUMNS * 2));
      const width = chars.length * cell;
      const x0 = op.align === 'center' ? Math.max(0, Math.round((CAT_DOTS - width) / 2)) : 0;
      ctx.font = `${op.bold ? 'bold ' : ''}${FONT_PX * op.scale}px "Roboto Mono", "DejaVu Sans Mono", "Courier New", monospace`;
      const baseline = op.y + Math.round(FONT_PX * 0.95) * op.scale;
      chars.forEach((ch, i) => {
        if (ch !== ' ') ctx.fillText(ch, x0 + i * cell + cell / 2, baseline);
      });
    }
  }

  const { data } = ctx.getImageData(0, 0, CAT_DOTS, height);
  return packRows(data, height);
}
