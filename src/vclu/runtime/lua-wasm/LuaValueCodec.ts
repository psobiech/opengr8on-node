/**
 * Values crossing the Lua ↔ host boundary of the wasm Lua engine. TypeScript side of the format
 * documented in native/lua-wasm/clu_shim.c (little endian):
 *   0 nil | 1 false | 2 true | 3 integer: i64 | 4 number: f64 | 5 string: u32 length, bytes
 *   6 table: u32 n, n values (array part), u32 m, m key/value pairs
 *   7 object (Lua → host only): name, class, sn, hwType, ip, channel, module name
 */

export type LuaValue = null | boolean | number | bigint | string | LuaTable | LuaObjectDescriptor;

/** A Lua table: array part 1..n and every other key. */
export class LuaTable {
  constructor(
    readonly arrayPart: LuaValue[] = [],
    readonly mapPart: Map<LuaValue, LuaValue> = new Map(),
  ) {}

  /** Value of a string or number key from the array or the map part (undefined if absent). */
  get(key: string | number): LuaValue | undefined {
    if (typeof key === 'number' && Number.isInteger(key) && key >= 1 && key <= this.arrayPart.length) {
      return this.arrayPart[key - 1];
    }
    return this.mapPart.get(key);
  }
}

/** An OBJECT:new table passed to the host (`self` / `obj`); the host never holds Lua references. */
export class LuaObjectDescriptor {
  constructor(
    readonly name: string,
    readonly classId: number,
    readonly serialNumber: LuaValue,
    readonly hardwareType: LuaValue,
    readonly ipAddress: LuaValue,
    readonly channel: LuaValue,
    readonly moduleName: string | null,
  ) {}
}

/** Values accepted when encoding: plain arrays become the array part, plain objects the map part. */
export type LuaEncodable =
  | LuaValue
  | undefined
  | readonly LuaEncodable[]
  | { readonly [key: string]: LuaEncodable };

export const MAX_TABLE_DEPTH = 8;

const TAG_NIL = 0;
const TAG_FALSE = 1;
const TAG_TRUE = 2;
const TAG_INTEGER = 3;
const TAG_NUMBER = 4;
const TAG_STRING = 5;
const TAG_TABLE = 6;
const TAG_OBJECT = 7;
const RESULT_OK = 0;
const RESULT_ERROR = 1;
const MIN_INT64 = -(2n ** 63n);
const MAX_INT64 = 2n ** 63n - 1n;
const UTF8_DECODER = new TextDecoder('utf-8');
const UTF8_ENCODER = new TextEncoder();

/** `u32 count, values` (arguments of a __clu call). */
export function decodeValueList(bytes: Uint8Array): LuaValue[] {
  const reader = new ByteReader(bytes);
  const count = reader.readUint32();
  const values: LuaValue[] = [];
  for (let i = 0; i < count; i++) values.push(decodeValue(reader, 0));
  reader.expectEnd();
  return values;
}

export function encodeValueList(values: readonly LuaEncodable[]): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint32(values.length);
  for (const value of values) encodeValue(writer, value, 0);
  return writer.toBytes();
}

/** Result of a __clu call: `0, u32 count, values`. */
export function encodeOkResult(values: readonly LuaEncodable[]): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint8(RESULT_OK);
  writer.writeUint32(values.length);
  for (const value of values) encodeValue(writer, value, 0);
  return writer.toBytes();
}

/** Failed __clu call: `1, message`; Lua raises the message. */
export function encodeErrorResult(message: string): Uint8Array {
  const writer = new ByteWriter();
  writer.writeUint8(RESULT_ERROR);
  encodeValue(writer, message, 0);
  return writer.toBytes();
}

export function encodeSingleValue(value: LuaEncodable): Uint8Array {
  const writer = new ByteWriter();
  encodeValue(writer, value, 0);
  return writer.toBytes();
}

export function decodeSingleValue(bytes: Uint8Array): LuaValue {
  const reader = new ByteReader(bytes);
  const value = decodeValue(reader, 0);
  reader.expectEnd();
  return value;
}

function encodeValue(writer: ByteWriter, value: LuaEncodable, depth: number): void {
  if (value === null || value === undefined) {
    writer.writeUint8(TAG_NIL);
  } else if (typeof value === 'boolean') {
    writer.writeUint8(value ? TAG_TRUE : TAG_FALSE);
  } else if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && !Object.is(value, -0)) {
      writer.writeUint8(TAG_INTEGER);
      writer.writeInt64(BigInt(value));
    } else {
      writer.writeUint8(TAG_NUMBER);
      writer.writeFloat64(value);
    }
  } else if (typeof value === 'bigint') {
    if (value < MIN_INT64 || value > MAX_INT64) throw new RangeError(`integer out of the Lua range: ${value}`);
    writer.writeUint8(TAG_INTEGER);
    writer.writeInt64(value);
  } else if (typeof value === 'string') {
    const bytes = UTF8_ENCODER.encode(value);
    writer.writeUint8(TAG_STRING);
    writer.writeUint32(bytes.length);
    writer.writeBytes(bytes);
  } else if (value instanceof LuaObjectDescriptor) {
    throw new TypeError('an object descriptor cannot be passed to Lua');
  } else {
    if (depth >= MAX_TABLE_DEPTH) throw new RangeError('tables nested too deep');
    encodeTable(writer, value, depth + 1);
  }
}

function encodeTable(
  writer: ByteWriter,
  table: LuaTable | readonly LuaEncodable[] | { readonly [key: string]: LuaEncodable },
  depth: number,
): void {
  const arrayPart: readonly LuaEncodable[] = table instanceof LuaTable ? table.arrayPart : Array.isArray(table) ? table : [];
  const mapEntries: [LuaEncodable, LuaEncodable][] = table instanceof LuaTable
    ? [...table.mapPart.entries()]
    : Array.isArray(table) ? [] : Object.entries(table);
  writer.writeUint8(TAG_TABLE);
  writer.writeUint32(arrayPart.length);
  for (const element of arrayPart) encodeValue(writer, element, depth);
  writer.writeUint32(mapEntries.length);
  for (const [key, element] of mapEntries) {
    if (key === null || key === undefined) throw new TypeError('a Lua table key cannot be nil');
    encodeValue(writer, key, depth);
    encodeValue(writer, element, depth);
  }
}

function decodeValue(reader: ByteReader, depth: number): LuaValue {
  const tag = reader.readUint8();
  switch (tag) {
    case TAG_NIL: return null;
    case TAG_FALSE: return false;
    case TAG_TRUE: return true;
    case TAG_INTEGER: {
      const integerValue = reader.readInt64();
      const asNumber = Number(integerValue);
      return Number.isSafeInteger(asNumber) ? asNumber : integerValue;
    }
    case TAG_NUMBER: return reader.readFloat64();
    case TAG_STRING: return UTF8_DECODER.decode(reader.readBytes(reader.readUint32()));
    case TAG_TABLE: {
      if (depth >= MAX_TABLE_DEPTH) throw new RangeError('tables nested too deep');
      const arrayPart: LuaValue[] = [];
      const arrayCount = reader.readUint32();
      for (let i = 0; i < arrayCount; i++) arrayPart.push(decodeValue(reader, depth + 1));
      const mapPart = new Map<LuaValue, LuaValue>();
      const mapCount = reader.readUint32();
      for (let i = 0; i < mapCount; i++) {
        const key = decodeValue(reader, depth + 1);
        mapPart.set(key, decodeValue(reader, depth + 1));
      }
      return new LuaTable(arrayPart, mapPart);
    }
    case TAG_OBJECT: {
      const [name, classId, serialNumber, hardwareType, ipAddress, channel, moduleName] =
        Array.from({ length: 7 }, () => decodeValue(reader, MAX_TABLE_DEPTH));
      return new LuaObjectDescriptor(
        String(name),
        Number(classId),
        serialNumber,
        hardwareType,
        ipAddress,
        channel,
        typeof moduleName === 'string' ? moduleName : null,
      );
    }
    default:
      throw new RangeError(`unknown value tag ${tag}`);
  }
}

class ByteWriter {
  private _bytes = new Uint8Array(256);
  private _view = new DataView(this._bytes.buffer);
  private _length = 0;

  writeUint8(value: number): void {
    this._reserve(1);
    this._view.setUint8(this._length, value);
    this._length += 1;
  }

  writeUint32(value: number): void {
    this._reserve(4);
    this._view.setUint32(this._length, value, true);
    this._length += 4;
  }

  writeInt64(value: bigint): void {
    this._reserve(8);
    this._view.setBigInt64(this._length, value, true);
    this._length += 8;
  }

  writeFloat64(value: number): void {
    this._reserve(8);
    this._view.setFloat64(this._length, value, true);
    this._length += 8;
  }

  writeBytes(bytes: Uint8Array): void {
    this._reserve(bytes.length);
    this._bytes.set(bytes, this._length);
    this._length += bytes.length;
  }

  toBytes(): Uint8Array {
    return this._bytes.slice(0, this._length);
  }

  private _reserve(byteCount: number): void {
    if (this._length + byteCount <= this._bytes.length) return;
    let capacity = this._bytes.length * 2;
    while (capacity < this._length + byteCount) capacity *= 2;
    const grown = new Uint8Array(capacity);
    grown.set(this._bytes.subarray(0, this._length));
    this._bytes = grown;
    this._view = new DataView(grown.buffer);
  }
}

class ByteReader {
  private readonly _view: DataView;
  private _position = 0;

  constructor(private readonly _bytes: Uint8Array) {
    this._view = new DataView(_bytes.buffer, _bytes.byteOffset, _bytes.byteLength);
  }

  readUint8(): number {
    this._require(1);
    return this._view.getUint8(this._position++);
  }

  readUint32(): number {
    this._require(4);
    const value = this._view.getUint32(this._position, true);
    this._position += 4;
    return value;
  }

  readInt64(): bigint {
    this._require(8);
    const value = this._view.getBigInt64(this._position, true);
    this._position += 8;
    return value;
  }

  readFloat64(): number {
    this._require(8);
    const value = this._view.getFloat64(this._position, true);
    this._position += 8;
    return value;
  }

  readBytes(length: number): Uint8Array {
    this._require(length);
    const bytes = this._bytes.subarray(this._position, this._position + length);
    this._position += length;
    return bytes;
  }

  expectEnd(): void {
    if (this._position !== this._bytes.length) throw new RangeError('trailing bytes after the value');
  }

  private _require(byteCount: number): void {
    if (this._position + byteCount > this._bytes.length) throw new RangeError('truncated value');
  }
}
