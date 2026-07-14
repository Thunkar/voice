/**
 * String <-> field-array packing shared by tests and the app.
 *
 * Convention (must match the contract + TXE tests): UTF-8 bytes are split into
 * 31-byte chunks, each chunk right-aligned (big-endian) in a 32-byte field.
 * `[0x616c696365, 0]` is "alice" in 2 fields. Unused trailing fields are zero.
 */
import { Fr } from "@aztec/aztec.js/fields";

export const FIELD_BYTES = 31;

/** Max byte lengths implied by the contract's fixed array sizes. */
export const NAME_FIELDS = 2; // 62 bytes
export const CONTENT_FIELDS = 10; // 310 bytes

export function stringToFields(s: string, numFields: number): Fr[] {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length === 0) {
    throw new Error("Empty string");
  }
  if (bytes.length > numFields * FIELD_BYTES) {
    throw new Error(
      `String too long: ${bytes.length} bytes > ${numFields * FIELD_BYTES}`,
    );
  }
  const fields: Fr[] = [];
  for (let i = 0; i < numFields; i++) {
    const chunk = bytes.slice(i * FIELD_BYTES, (i + 1) * FIELD_BYTES);
    const buf = new Uint8Array(32);
    buf.set(chunk, 32 - chunk.length);
    fields.push(Fr.fromBuffer(Buffer.from(buf)));
  }
  return fields;
}

export function fieldsToString(fields: (Fr | bigint)[]): string {
  const chunks: Uint8Array[] = [];
  for (const f of fields) {
    const value = typeof f === "bigint" ? f : f.toBigInt();
    if (value === 0n) continue;
    let hex = value.toString(16);
    if (hex.length % 2 === 1) hex = "0" + hex;
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    chunks.push(bytes);
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.length;
  }
  return new TextDecoder().decode(all);
}
