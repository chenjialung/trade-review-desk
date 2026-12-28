import type { OHLCBar } from '@tradecanvas/chart';

export interface ParsedCsv {
  bars: OHLCBar[];
  sourceIntervalSec: number;
  skippedRows: number;
  duplicateRows: number;
  warnings: string[];
}

export class CsvImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvImportError';
  }
}

/** 支持的源周期（秒）。只要不是这些周期，就没法可靠地聚合成我们的目标周期。 */
const KNOWN_INTERVALS = [1, 5, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 28800, 43200, 86400];

function normalizeHeader(value: string): string {
  return value
    .replace(/^\uFEFF/, '')
    .replace(/[<>"']/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

function detectDelimiter(line: string): string {
  const candidates = [',', ';', '\t', '|'];
  let best = ',';
  let bestCount = -1;
  for (const candidate of candidates) {
    let count = 0;
    let quoted = false;
    for (const char of line) {
      if (char === '"') quoted = !quoted;
      else if (char === candidate && !quoted) count++;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

function splitDelimited(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (char === delimiter && !quoted) {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current);
  return result;
}

function normalizeTimePart(value: string): string {
  let time = value.trim().replace(',', '.');
  if (!time) return '00:00:00';
  // HH:mm -> HH:mm:00
  if (/^\d{1,2}:\d{2}$/.test(time)) time = `${time}:00`;
  // HH:mm:ss -> pad hour
  if (/^\d{1,2}:\d{2}:\d{2}(\.\d+)?$/.test(time)) {
    const [hms, fraction] = time.split('.');
    const pieces = hms!.split(':');
    const hour = pieces[0]!.padStart(2, '0');
    time = `${hour}:${pieces[1]}:${pieces[2]}${fraction ? `.${fraction}` : ''}`;
  }
  return time;
}

/**
 * 解析时间戳。
 * 没有携带时区的时间按 UTC 原样解释——这样 MT5/券商导出的“墙上时间”
 * 在图表上仍显示相同的日期与钟点。
 */
export function parseTimestamp(raw: string, timePart?: string): number | null {
  let value = `${raw ?? ''} ${timePart ?? ''}`.trim().replace(/^["']|["']$/g, '');
  if (!value) return null;

  value = value.replace(/[年]/g, '-').replace(/[月]/g, '-').replace(/[日]/g, ' ').replace(/\s+/g, ' ').trim();

  // 纯数字：秒 / 毫秒
  if (/^\d{10}(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  if (/^\d{13}$/.test(value)) return Number(value);
  if (/^\d{8}$/.test(value)) {
    value = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)} 00:00:00`;
  }

  let iso: string | null = null;
  // DD.MM.YYYY / DD/MM/YYYY HH:mm[:ss]
  const dayFirst = value.match(/^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})(?:[ T](.+))?$/);
  if (dayFirst) {
    const day = dayFirst[1]!.padStart(2, '0');
    const month = dayFirst[2]!.padStart(2, '0');
    const year = dayFirst[3]!;
    iso = `${year}-${month}-${day}T${normalizeTimePart(dayFirst[4] ?? '')}`;
  } else {
    // YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD HH:mm[:ss]
    const yearFirst = value.match(/^(\d{4})[.\/-](\d{1,2})[.\/-](\d{1,2})(?:[ T](.+))?$/);
    if (yearFirst) {
      const month = yearFirst[2]!.padStart(2, '0');
      const day = yearFirst[3]!.padStart(2, '0');
      iso = `${yearFirst[1]}-${month}-${day}T${normalizeTimePart(yearFirst[4] ?? '')}`;
    } else if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
      iso = value;
    }
  }
  if (!iso) return null;

  // 带时区后缀的原样解析；不带时区的按 UTC。
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(iso)) iso += 'Z';
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function parseNumber(raw: string): number | null {
  if (raw == null) return null;
  let value = raw.trim().replace(/^["']|["']$/g, '');
  if (!value || value === '-' || value === 'null' || value === 'NaN') return null;
  // 千分位（如 "1,234.50"）
  if (/^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(value)) value = value.replace(/,/g, '');
  // 欧式小数逗号（如 "1,08420"）
  else if (/^[+-]?\d+,\d+$/.test(value)) value = value.replace(',', '.');
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function findColumn(headers: string[], names: readonly string[]): number {
  for (const name of names) {
    const index = headers.indexOf(name);
    if (index >= 0) return index;
  }
  return -1;
}

function inferIntervalSeconds(bars: readonly OHLCBar[]): number {
  if (bars.length < 2) return 0;
  const counts = new Map<number, number>();
  for (let i = 1; i < bars.length; i++) {
    const diff = Math.round((bars[i]!.time - bars[i - 1]!.time) / 1000);
    if (diff <= 0) continue;
    counts.set(diff, (counts.get(diff) ?? 0) + 1);
  }
  let best = 0;
  let bestCount = -1;
  for (const [interval, count] of [...counts.entries()].sort((a, b) => a[0] - b[0])) {
    if (count > bestCount) {
      best = interval;
      bestCount = count;
    }
  }
  return best;
}

/**
 * 解析 OHLCV CSV。
 * 支持逗号/分号/制表符分隔；表头忽略大小写、尖括号（MT5 的 <DATE> 等）与空格；
 * 必需列：timestamp,open,high,low,close；volume 可选。
 */
export function parseOhlcvCsv(text: string): ParsedCsv {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new CsvImportError('文件是空的，没有可读取的内容。');
  }
  const rawLines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let headerIndex = -1;
  for (let i = 0; i < rawLines.length; i++) {
    if (rawLines[i]!.trim().length > 0) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex < 0) throw new CsvImportError('文件里没有有效内容。');

  const headerLine = rawLines[headerIndex]!;
  const delimiter = detectDelimiter(headerLine);
  const headers = splitDelimited(headerLine, delimiter).map(normalizeHeader);

  const openIndex = findColumn(headers, ['open', 'o', 'openprice', '开盘', '开盘价']);
  const highIndex = findColumn(headers, ['high', 'h', 'highprice', '最高', '最高价']);
  const lowIndex = findColumn(headers, ['low', 'l', 'lowprice', '最低', '最低价']);
  const closeIndex = findColumn(headers, ['close', 'c', 'closeprice', '收盘', '收盘价']);
  const volumeIndex = findColumn(headers, ['tickvol', 'tickvolume', 'tickvolume', 'volume', 'vol', '成交量']);

  const dateIndex = findColumn(headers, ['date', '日期']);
  const timeOnlyIndex = findColumn(headers, ['time', '时间']);
  const stampIndex = findColumn(headers, ['timestamp', 'datetime', 'datetimeutc', 'opentime', 'date_time', '日期时间']);
  let timestampIndex = stampIndex;
  let separateTime = false;
  if (timestampIndex < 0) {
    if (dateIndex >= 0 && timeOnlyIndex >= 0 && dateIndex !== timeOnlyIndex) {
      timestampIndex = dateIndex;
      separateTime = true;
    } else if (dateIndex >= 0) {
      timestampIndex = dateIndex;
    } else if (timeOnlyIndex >= 0) {
      timestampIndex = timeOnlyIndex;
    }
  }

  const missing: string[] = [];
  if (timestampIndex < 0) missing.push('时间列（timestamp / date + time / open time）');
  if (openIndex < 0) missing.push('open（开盘价）');
  if (highIndex < 0) missing.push('high（最高价）');
  if (lowIndex < 0) missing.push('low（最低价）');
  if (closeIndex < 0) missing.push('close（收盘价）');
  if (missing.length > 0) {
    throw new CsvImportError(
      `表头缺少必需列：${missing.join('、')}。表头需包含 timestamp,open,high,low,close（volume 可选）。`,
    );
  }

  const bars: OHLCBar[] = [];
  let skippedRows = 0;
  let badOhlc = 0;
  let badTime = 0;
  let badNumber = 0;
  let firstInvalidExample = '';

  const remember = (rowNumber: number, reason: string) => {
    if (!firstInvalidExample) firstInvalidExample = `第 ${rowNumber} 行：${reason}`;
  };

  for (let i = headerIndex + 1; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (!line.trim()) continue;
    const columns = splitDelimited(line, delimiter);
    if (columns.length < 2) {
      skippedRows++;
      continue;
    }
    const timeRaw = columns[timestampIndex] ?? '';
    const timePart = separateTime ? (columns[timeOnlyIndex] ?? '') : undefined;
    const time = parseTimestamp(timeRaw, timePart);
    if (time == null) {
      skippedRows++;
      badTime++;
      remember(i + 1, `时间无法解析（${timeRaw}${timePart ? ` ${timePart}` : ''}）`);
      continue;
    }
    const open = parseNumber(columns[openIndex] ?? '');
    const high = parseNumber(columns[highIndex] ?? '');
    const low = parseNumber(columns[lowIndex] ?? '');
    const close = parseNumber(columns[closeIndex] ?? '');
    if (open == null || high == null || low == null || close == null) {
      skippedRows++;
      badNumber++;
      remember(i + 1, 'OHLC 中有非数字或空值');
      continue;
    }
    let volume = 0;
    if (volumeIndex >= 0) {
      const parsedVolume = parseNumber(columns[volumeIndex] ?? '');
      if (parsedVolume != null) volume = Math.max(0, parsedVolume);
    }
    const tolerance = Math.max(1e-9, Math.abs(close) * 1e-9);
    const valid =
      open > 0 && high > 0 && low > 0 && close > 0 &&
      high + tolerance >= Math.max(open, close, low) &&
      low - tolerance <= Math.min(open, close, high);
    if (!valid) {
      skippedRows++;
      badOhlc++;
      remember(i + 1, `OHLC 不合法（O=${open} H=${high} L=${low} C=${close}）`);
      continue;
    }
    bars.push({ time, open, high, low, close, volume });
  }

  if (bars.length < 2) {
    const detail = firstInvalidExample ? `（${firstInvalidExample}）` : '';
    throw new CsvImportError(`没有解析出足够的 K 线（至少需要 2 根）。请检查列名、时间格式和数值${detail}。`);
  }

  bars.sort((a, b) => a.time - b.time);
  const deduped: OHLCBar[] = [];
  let duplicateRows = 0;
  for (const bar of bars) {
    if (deduped.length > 0 && deduped[deduped.length - 1]!.time === bar.time) {
      deduped[deduped.length - 1] = bar;
      duplicateRows++;
    } else {
      deduped.push(bar);
    }
  }
  if (deduped.length < 2) {
    throw new CsvImportError('去重后只剩 1 根 K 线，无法形成图表。');
  }

  const sourceIntervalSec = inferIntervalSeconds(deduped);
  if (!KNOWN_INTERVALS.includes(sourceIntervalSec)) {
    throw new CsvImportError(
      `无法识别源 K 线周期（推断为 ${sourceIntervalSec} 秒）。请导入 1m / 5m / 15m / 30m / 1h / 4h / 1d 等标准周期的 K 线。`,
    );
  }

  const warnings: string[] = [];
  if (skippedRows > 0) {
    const parts: string[] = [];
    if (badTime) parts.push(`时间无效 ${badTime} 行`);
    if (badNumber) parts.push(`数字无效 ${badNumber} 行`);
    if (badOhlc) parts.push(`OHLC 不合法 ${badOhlc} 行`);
    warnings.push(`已跳过 ${skippedRows} 行无效数据（${parts.join('，')}）。${firstInvalidExample}`);
  }
  if (duplicateRows > 0) warnings.push(`发现 ${duplicateRows} 个重复时间戳，已保留同一时间的最后一根 K 线。`);

  return {
    bars: deduped,
    sourceIntervalSec,
    skippedRows,
    duplicateRows,
    warnings,
  };
}

/** 把文件读成文本；支持 .csv 与 .csv.gz。 */
export async function readCsvFile(file: File): Promise<string> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.gz')) {
    if (typeof DecompressionStream === 'undefined') {
      throw new CsvImportError('当前浏览器不支持直接解压 .gz，请先解压成 .csv 再导入。');
    }
    try {
      const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
      return await new Response(stream).text();
    } catch {
      throw new CsvImportError('这个 .gz 文件解压失败，请确认它是 gzip 压缩的 CSV。');
    }
  }
  return file.text();
}
