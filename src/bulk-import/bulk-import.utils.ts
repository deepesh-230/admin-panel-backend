export function normalizeRow(
  raw: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    out[key.trim().toLowerCase()] = String(value).trim();
  }
  return out;
}

export function pick(row: Record<string, string>, ...keys: string[]): string {
  for (const key of keys) {
    const val = row[key.toLowerCase()];
    if (val) return val;
  }
  return '';
}

/** Split comma-delimited cell values; trim and drop empties. */
export function splitDelimited(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return [
    ...new Set(
      value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
}

export function parseBool(value: string | undefined, fallback = true): boolean {
  if (!value) return fallback;
  const v = value.toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(v)) return true;
  if (['false', '0', 'no', 'n'].includes(v)) return false;
  return fallback;
}

export function parseIntSafe(value: string | undefined, fallback = 0): number {
  if (!value) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

export function parseFloatSafe(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : undefined;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function parseCsvLine(line: string): string[] {
  const values: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      values.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  values.push(current);
  return values;
}

export async function forEachCsvRow(
  filePath: string,
  onRow: (row: Record<string, string>, rowNumber: number) => Promise<void>,
  onHeaders?: (headers: string[]) => void,
): Promise<{ total: number }> {
  const fs = await import('fs');
  const readline = await import('readline');

  const fileStream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  let headers: string[] = [];
  let rowNumber = 1;
  let inMultiLine = false;
  let accumulatedLine = '';

  for await (const rawLine of rl) {
    if (!rawLine.trim() && !inMultiLine) continue;

    let quoteCount = 0;
    for (let i = 0; i < rawLine.length; i++) {
      if (rawLine[i] === '"') quoteCount++;
    }

    if (inMultiLine) {
      accumulatedLine += '\n' + rawLine;
      if (quoteCount % 2 === 1) {
        inMultiLine = false;
      } else {
        continue;
      }
    } else {
      if (quoteCount % 2 === 1) {
        inMultiLine = true;
        accumulatedLine = rawLine;
        continue;
      }
      accumulatedLine = rawLine;
    }

    if (headers.length === 0) {
      headers = parseCsvLine(accumulatedLine).map((h) =>
        h.trim().replace(/^\uFEFF/, ''),
      );
      onHeaders?.(headers);
      continue;
    }

    rowNumber++;
    const values = parseCsvLine(accumulatedLine);
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => {
      if (h) row[h] = values[idx] ?? '';
    });

    await onRow(row, rowNumber);
  }

  return { total: Math.max(0, rowNumber - 1) };
}

export async function countCsvRows(filePath: string): Promise<number> {
  const fs = await import('fs');
  const readline = await import('readline');

  const fileStream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  let rowCount = 0;
  let isFirstLine = true;
  let inMultiLine = false;

  for await (const rawLine of rl) {
    if (!rawLine.trim() && !inMultiLine) continue;

    let quoteCount = 0;
    for (let i = 0; i < rawLine.length; i++) {
      if (rawLine[i] === '"') quoteCount++;
    }

    if (inMultiLine) {
      if (quoteCount % 2 === 1) {
        inMultiLine = false;
      } else {
        continue;
      }
    } else {
      if (quoteCount % 2 === 1) {
        inMultiLine = true;
        continue;
      }
    }

    if (isFirstLine) {
      isFirstLine = false;
      continue;
    }

    rowCount++;
  }

  return rowCount;
}

