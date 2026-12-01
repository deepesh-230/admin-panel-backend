import { receiptLogo } from './receipt-logo';

type ReceiptInput = {
  id: string;
  payerName?: string | null;
  payerEmail?: string | null;
  payerPhone?: string | null;
  amount: { toString(): string } | number;
  currency?: string | null;
  paymentId?: string | null;
  orderId?: string | null;
  paidAt?: Date | null;
  createdAt: Date;
  donorDetails?: unknown;
  taxNote?: string | null;
};

/** Helvetica widths in 1/1000 em, enough to right-align receipt values. */
const HELVETICA: Record<string, number> = {
  ' ': 278, '.': 278, ',': 278, ':': 278, ';': 278, '-': 333, '/': 278,
  '(': 333, ')': 333, '@': 1015,
  '0': 556, '1': 556, '2': 556, '3': 556, '4': 556,
  '5': 556, '6': 556, '7': 556, '8': 556, '9': 556,
  A: 667, B: 667, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278,
  J: 500, K: 667, L: 556, M: 833, N: 722, O: 778, P: 667, Q: 778, R: 722,
  S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
  a: 556, b: 556, c: 500, d: 556, e: 556, f: 278, g: 556, h: 556, i: 222,
  j: 222, k: 500, l: 222, m: 833, n: 556, o: 556, p: 556, q: 556, r: 333,
  s: 500, t: 278, u: 556, v: 500, w: 722, x: 500, y: 500, z: 500,
};

function pdfEscape(value: string) {
  return value
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function textWidth(value: string, size: number, bold = false) {
  const units = [...value].reduce((sum, char) => sum + (HELVETICA[char] ?? 540), 0);
  return (units / 1000) * size * (bold ? 1.06 : 1);
}

function wrapText(value: string, size: number, maxWidth: number, bold = false) {
  const words = value.split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (textWidth(next, size, bold) <= maxWidth) {
      current = next;
      continue;
    }
    if (current) lines.push(current);
    current = word;
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

function detailString(details: unknown, key: string) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return '';
  const value = (details as Record<string, unknown>)[key];
  return typeof value === 'string' ? value.trim() : '';
}

function formatAmount(row: ReceiptInput) {
  const amount = Number(row.amount);
  const formatted = Number.isFinite(amount)
    ? amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })
    : String(row.amount);
  return `Rs. ${formatted}`;
}

function formatWhen(date: Date) {
  return date.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * One-page donation receipt laid out like the Lyftrr invoice:
 * letter-spaced brand, ruled detail rows, and a highlighted amount.
 */
export function buildDonationReceiptPdf(row: ReceiptInput) {
  const left = 40;
  const right = 555;
  const valueWidth = 280;
  const rows = [
    { label: 'Receipt No.', value: row.paymentId || row.orderId || row.id },
    { label: 'Date', value: formatWhen(row.paidAt ?? row.createdAt) },
    { label: 'Status', value: 'Paid' },
    { label: 'Name', value: row.payerName?.trim() || '' },
    { label: 'Email', value: row.payerEmail?.trim() || '' },
    { label: 'Phone', value: row.payerPhone?.trim() || '' },
    { label: 'PAN', value: detailString(row.donorDetails, 'pan') },
    { label: 'Address', value: detailString(row.donorDetails, 'address') },
    { label: 'City', value: detailString(row.donorDetails, 'city') },
    { label: 'State', value: detailString(row.donorDetails, 'state') },
    { label: 'Pincode', value: detailString(row.donorDetails, 'pincode') },
  ].filter((line) => line.value);

  const ops: string[] = [];
  const text = (font: 'F1' | 'F2', size: number, x: number, y: number, value: string, spacing = 0) => {
    ops.push(
      'BT',
      `/${font} ${size} Tf`,
      `${spacing} Tc`,
      `1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm`,
      `(${pdfEscape(value)}) Tj`,
      '0 Tc',
      'ET',
    );
  };

  const logoSize = 46;
  const logoX = left;
  const logoY = 752;
  const titleX = left + logoSize + 12;
  ops.push(
    'q',
    `${logoSize} 0 0 ${logoSize} ${logoX} ${logoY} cm`,
    '/Im1 Do',
    'Q',
  );

  ops.push('0.090 0.094 0.110 rg');
  text('F2', 16, titleX, 780, 'DIVYAANG DISHA', 1.6);

  ops.push('0.420 0.447 0.502 rg');
  text('F1', 9, titleX, 762, 'RECEIPT', 1.4);

  ops.push(
    '0.898 0.906 0.922 RG',
    '0.8 w',
    `${left} 740 m ${right} 740 l S`,
  );

  ops.push('0.090 0.094 0.110 rg');
  text('F2', 13, left, 714, 'Donation receipt');

  let y = 682;
  for (const line of rows) {
    const valueLines = wrapText(line.value, 11, valueWidth, true);
    const rowHeight = Math.max(28, valueLines.length * 14 + 14);
    const ruleY = y - rowHeight + 10;
    ops.push(
      '0.945 0.949 0.957 RG',
      '0.6 w',
      `${left} ${ruleY.toFixed(2)} m ${right} ${ruleY.toFixed(2)} l S`,
    );
    ops.push('0.420 0.447 0.502 rg');
    text('F1', 11, left, y, line.label);
    ops.push('0.090 0.094 0.110 rg');
    valueLines.forEach((valueLine, index) => {
      const width = textWidth(valueLine, 11, true);
      text('F2', 11, right - width, y - index * 14, valueLine);
    });
    y = ruleY - 16;
  }

  const boxTop = y - 8;
  const boxHeight = 48;
  const boxBottom = boxTop - boxHeight;
  ops.push(
    '0.969 0.973 0.980 rg',
    `${left} ${boxBottom.toFixed(2)} ${(right - left).toFixed(2)} ${boxHeight} re f`,
  );
  ops.push('0.420 0.447 0.502 rg');
  text('F1', 11, left + 16, boxBottom + 19, 'Amount');
  const amountLabel = formatAmount(row);
  ops.push('0.090 0.094 0.110 rg');
  text('F2', 16, right - 16 - textWidth(amountLabel, 16, true), boxBottom + 17, amountLabel);

  let cursorY = boxBottom - 26;
  const taxNote = row.taxNote?.trim();
  if (taxNote) {
    const paragraphs = taxNote.split(/\r?\n/);
    const taxLines: string[] = [];
    for (const para of paragraphs) {
      const p = para.trim();
      if (!p) continue;
      taxLines.push(...wrapText(p, 9.5, right - left, false));
    }
    if (taxLines.length > 0) {
      ops.push('0.216 0.255 0.318 rg');
      for (const line of taxLines) {
        text('F1', 9.5, left, cursorY, line);
        cursorY -= 13;
      }
      cursorY -= 12;
    }
  }

  const footerY = cursorY - 6;
  ops.push('0.612 0.639 0.686 rg');
  text('F1', 9, left, footerY, 'This is a system-generated receipt from Divyaang Disha.');
  text('F1', 9, left, footerY - 14, 'Thank you for supporting Divyaang Disha.');

  const content = Buffer.from(ops.join('\n'), 'latin1');
  const logo = Buffer.from(receiptLogo.flateBase64, 'base64');
  const imageDict = Buffer.from(
    `7 0 obj << /Type /XObject /Subtype /Image /Width ${receiptLogo.width} /Height ${receiptLogo.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${logo.length} >> stream\n`,
    'latin1',
  );
  const objects: Buffer[] = [
    Buffer.from('1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n', 'latin1'),
    Buffer.from('2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n', 'latin1'),
    Buffer.from(
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> /XObject << /Im1 7 0 R >> >> >> endobj\n',
      'latin1',
    ),
    Buffer.concat([
      Buffer.from(`4 0 obj << /Length ${content.length} >> stream\n`, 'latin1'),
      content,
      Buffer.from('\nendstream endobj\n', 'latin1'),
    ]),
    Buffer.from('5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n', 'latin1'),
    Buffer.from(
      '6 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj\n',
      'latin1',
    ),
    Buffer.concat([imageDict, logo, Buffer.from('\nendstream endobj\n', 'latin1')]),
  ];

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = [0];
  for (const object of objects) {
    offsets.push(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    chunks.push(object);
  }
  const xrefAt = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  let xref = `xref\n0 ${objects.length + 1}\n`;
  xref += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}
