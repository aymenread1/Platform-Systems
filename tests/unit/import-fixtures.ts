// T-15 / FR-07 test fixtures: workbooks written with ExcelJS, and hand-built zips (stored, no
// compression) for files ExcelJS cannot write: a macro-enabled workbook, a zip without a
// workbook part, and one whose central directory claims a huge unpacked size (zip bomb).
import { crc32 } from 'node:zlib';
import { IMPORT_COLUMNS } from '@beh/shared';
import ExcelJS from 'exceljs';

/** A workbook whose first sheet has `rows` (the first row is usually the header); `second`
 * fills a second sheet, which import must ignore. */
export async function workbook(rows: ExcelJS.CellValue[][], second: ExcelJS.CellValue[][] = []) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('users');
  for (const r of rows) ws.addRow(r);
  if (second.length > 0) {
    const other = wb.addWorksheet('other');
    for (const r of second) other.addRow(r);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const HEADER: ExcelJS.CellValue[] = [...IMPORT_COLUMNS];

/** A stored zip of `entries`; `claim` overrides the unpacked size written in the directory. */
export function zip(entries: Array<[string, string]>, claim?: number): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text);
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(claim ?? data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dirBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dirBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBuf, end]);
}
