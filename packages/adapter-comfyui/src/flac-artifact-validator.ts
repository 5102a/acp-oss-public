import { PlatformError } from "@acp/contract";

function fail(message: string): never { throw new PlatformError("VALIDATION_FAILED", message, "使用完整真实FLAC容器；文件后缀不能替代内容验证。", 422); }
const crc16Table = new Uint16Array(256);
for (let value = 0; value < 256; value++) {
  let crc = value << 8;
  for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x8005 : 0)) & 0xffff;
  crc16Table[value] = crc;
}

/** RFC 9639 native container/STREAMINFO checks, not audio quality acceptance. */
export function inspectFlac(bytes: Uint8Array) {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file.length < 42 || file.toString("ascii", 0, 4) !== "fLaC" || (file[4]! & 0x7f) !== 0 || file.readUIntBE(5, 3) !== 34) fail("FLAC STREAMINFO文件头缺失或截断");
  const minimumBlock = file.readUInt16BE(8), maximumBlock = file.readUInt16BE(10), minimumFrame = file.readUIntBE(12, 3), maximumFrame = file.readUIntBE(15, 3);
  const packed = file.readBigUInt64BE(18), sampleRate = Number(packed >> 44n), channels = Number((packed >> 41n) & 7n) + 1, bitsPerSample = Number((packed >> 36n) & 31n) + 1, totalSamples = Number(packed & 0xfffffffffn);
  if (minimumBlock < 16 || maximumBlock < minimumBlock || sampleRate <= 0 || bitsPerSample < 4 || bitsPerSample > 32 || (minimumFrame && maximumFrame && maximumFrame < minimumFrame)) fail("FLAC STREAMINFO参数不合法");
  let offset = 4, last = false, blocks = 0;
  while (!last) {
    if (offset + 4 > file.length || ++blocks > 256) fail("FLAC metadata截断或数量异常");
    const type = file[offset]! & 127, length = file.readUIntBE(offset + 1, 3);
    last = (file[offset]! & 128) !== 0;
    if (type === 127 || (blocks > 1 && type === 0) || offset + 4 + length > file.length) fail("FLAC metadata长度或类型不合法");
    offset += 4 + length;
  }
  if (offset + 8 > file.length || file[offset] !== 255 || (file[offset + 1]! & 0xfe) !== 0xf8) fail("FLAC缺少完整音频帧");
  const blockCode = file[offset + 2]! >> 4, rateCode = file[offset + 2]! & 15, channelCode = file[offset + 3]! >> 4, bitCode = (file[offset + 3]! >> 1) & 7;
  if (!blockCode || rateCode === 15 || channelCode > 10 || bitCode === 3 || (file[offset + 3]! & 1)) fail("FLAC音频帧头包含保留值");
  if ((channelCode < 8 ? channelCode + 1 : 2) !== channels) fail("FLAC帧与STREAMINFO声道数不一致");
  const explicitBits = [0, 8, 12, 0, 16, 20, 24, 32][bitCode]!;
  if (explicitBits && explicitBits !== bitsPerSample) fail("FLAC帧与STREAMINFO位深不一致");
  let cursor = offset + 4;
  const first = file[cursor++]!;
  let codedNumber = first, extraBytes = 0;
  if (first >= 128) {
    let leading = 0; for (let mask = 128; first & mask; mask >>= 1) leading++;
    if (leading < 2 || leading > 7) fail("FLAC帧编号不合法");
    codedNumber = first & ((1 << (7 - leading)) - 1); extraBytes = leading - 1;
    for (let index = 0; index < extraBytes; index++) { const next = file[cursor++]; if (next === undefined || (next & 0xc0) !== 0x80) fail("FLAC帧编号截断"); codedNumber = codedNumber * 64 + (next & 63); }
  }
  if (codedNumber !== 0) fail("FLAC不是从首帧开始的完整容器");
  if (blockCode === 6) cursor++; else if (blockCode === 7) cursor += 2;
  if (rateCode === 12) cursor++; else if (rateCode === 13 || rateCode === 14) cursor += 2;
  if (cursor + 4 > file.length) fail("FLAC帧头或音频数据截断");
  let headerCrc = 0;
  for (let position = offset; position <= cursor; position++) { headerCrc ^= file[position]!; for (let bit = 0; bit < 8; bit++) headerCrc = ((headerCrc << 1) ^ ((headerCrc & 128) ? 7 : 0)) & 255; }
  if (headerCrc !== 0) fail("FLAC首帧header CRC不一致");
  // Each native frame including its CRC-16 has zero residue. Their concatenation
  // also has zero residue, catching truncated/corrupted tail data without decoding.
  let audioCrc = 0;
  for (let position = offset; position < file.length; position++) audioCrc = ((audioCrc << 8) ^ crc16Table[((audioCrc >> 8) ^ file[position]!) & 255]!) & 0xffff;
  if (audioCrc !== 0) fail("FLAC音频帧CRC不一致或尾部截断");
  return { sample_rate: sampleRate, channels, bits_per_sample: bitsPerSample, total_samples: totalSamples, metadata_blocks: blocks, audio_offset: offset, crc16_residue: 0, duration_seconds: totalSamples ? totalSamples / sampleRate : null, scope: "native container integrity, not decoding or listening acceptance" };
}
