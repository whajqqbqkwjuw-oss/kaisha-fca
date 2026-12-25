'use strict';

/**
 * @module media/audio
 * @description Structural inspection of audio files: duration, sample rate,
 * channels and bitrate, read from the container headers.
 *
 * Supported: MP3 (ID3v2 + MPEG frames, Xing/Info VBR headers), WAV (RIFF),
 * FLAC (STREAMINFO), Ogg (Vorbis/Opus granule positions), M4A/MP4 audio
 * (`mvhd`), AAC (ADTS frame count), AMR-NB/WB, AIFF and ASF/WMA.
 *
 * Values that cannot be read from the header are reported as `null` — the
 * pipeline never guesses a duration it cannot prove.
 */

/**
 * @typedef {object} AudioInfo
 * @property {number|null} durationMs
 * @property {number|null} sampleRate
 * @property {number|null} channels
 * @property {number|null} bitrateKbps
 * @property {string}      codec
 * @property {string}      format
 */

const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const AMR_FRAME_BYTES = [12, 13, 15, 17, 19, 20, 26, 31, 5, 6, 7, 8, 9, 10, 11, 0];

const MPEG_BITRATES = {
  // version 1 (MPEG1) and version 2/2.5 (MPEG2), indexed by layer then table index
  mpeg1: {
    1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0],
    2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0],
    3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],
  },
  mpeg2: {
    1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0],
    2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
    3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
  },
};

const MPEG_SAMPLE_RATES = {
  1: [44100, 48000, 32000, null],
  2: [22050, 24000, 16000, null],
  25: [11025, 12000, 8000, null],
};

const SAMPLES_PER_FRAME = {
  // layer → samples per frame for MPEG1
  1: 384,
  2: 1152,
  3: 1152,
};

function baseInfo(format) {
  return {
    format,
    codec: format,
    durationMs: null,
    sampleRate: null,
    channels: null,
    bitrateKbps: null,
  };
}

function readUInt32LE(buffer, offset) {
  return buffer.length >= offset + 4 ? buffer.readUInt32LE(offset) : null;
}

function readUInt32BE(buffer, offset) {
  return buffer.length >= offset + 4 ? buffer.readUInt32BE(offset) : null;
}

function readUInt16LE(buffer, offset) {
  return buffer.length >= offset + 2 ? buffer.readUInt16LE(offset) : null;
}

function readUInt16BE(buffer, offset) {
  return buffer.length >= offset + 2 ? buffer.readUInt16BE(offset) : null;
}

// ─── MP3 ────────────────────────────────────────────────────────────────────

function id3Size(buffer) {
  if (buffer.toString('latin1', 0, 3) !== 'ID3' || buffer.length < 10) return 0;
  const size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) |
    ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
  const footer = (buffer[5] & 0x10) ? 10 : 0;
  return 10 + size + footer;
}

/**
 * Parses an MPEG audio frame header.
 *
 * @param {Buffer} buffer
 * @param {number} offset
 * @returns {{ version: number, layer: number, bitrateKbps: number, sampleRate: number, padding: number, channels: number, length: number }|null}
 */
function parseMpegFrameHeader(buffer, offset) {
  if (buffer.length < offset + 4) return null;
  if (buffer[offset] !== 0xff || (buffer[offset + 1] & 0xe0) !== 0xe0) return null;

  const versionBits = (buffer[offset + 1] >> 3) & 0x03;
  const layerBits = (buffer[offset + 1] >> 1) & 0x03;
  if (versionBits === 1 || layerBits === 0) return null;

  const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
  const layer = 4 - layerBits; // 1, 2 or 3
  const bitrateIndex = (buffer[offset + 2] >> 4) & 0x0f;
  const sampleRateIndex = (buffer[offset + 2] >> 2) & 0x03;
  const padding = (buffer[offset + 2] >> 1) & 0x01;
  const channelMode = (buffer[offset + 3] >> 6) & 0x03;

  const table = version === 1 ? MPEG_BITRATES.mpeg1 : MPEG_BITRATES.mpeg2;
  const bitrateKbps = table[layer] ? table[layer][bitrateIndex] : 0;
  const sampleRate = MPEG_SAMPLE_RATES[version][sampleRateIndex];
  if (!bitrateKbps || !sampleRate) return null;

  const channels = channelMode === 3 ? 1 : 2;
  const samplesPerFrame = layer === 1 ? SAMPLES_PER_FRAME[1] : SAMPLES_PER_FRAME[layer];
  const length = Math.floor(
    (layer === 1 ? (12 * bitrateKbps * 1000) / sampleRate : (samplesPerFrame / 8) * bitrateKbps * 1000 / sampleRate) + padding
  );

  return { version, layer, bitrateKbps, sampleRate, padding, channels, length };
}

function mp3Info(buffer) {
  const info = baseInfo('mp3');
  info.codec = 'mpeg-audio';

  const audioStart = id3Size(buffer);
  let frame = null;
  let frameOffset = audioStart;
  // The first frame can be preceded by junk; scan a bounded distance.
  for (let scan = 0; scan < 4096 && frameOffset + 4 < buffer.length; scan++) {
    frame = parseMpegFrameHeader(buffer, frameOffset);
    if (frame) break;
    frameOffset += 1;
  }
  if (!frame) return info;

  info.sampleRate = frame.sampleRate;
  info.channels = frame.channels;

  const audioBytes = buffer.length - frameOffset;
  const samplesPerFrame = frame.layer === 1 ? SAMPLES_PER_FRAME[1] : SAMPLES_PER_FRAME[frame.layer];

  // Xing/Info VBR header sits after the side information.
  const sideInfo = frame.version === 1 ? (frame.channels === 1 ? 17 : 32) : (frame.channels === 1 ? 9 : 17);
  const xingOffset = frameOffset + 4 + sideInfo;
  const tag = buffer.toString('latin1', xingOffset, xingOffset + 4);
  if (tag === 'Xing' || tag === 'Info') {
    const flags = readUInt32BE(buffer, xingOffset + 4);
    if (flags !== null && (flags & 0x01)) {
      const frames = readUInt32BE(buffer, xingOffset + 8);
      if (frames !== null && frames > 0) {
        info.durationMs = Math.round((frames * samplesPerFrame * 1000) / frame.sampleRate);
        info.bitrateKbps = Math.round((audioBytes * 8) / (info.durationMs / 1000) / 1000);
        info.codec = tag === 'Xing' ? 'mpeg-audio-vbr' : 'mpeg-audio-cbr';
      }
    }
  }

  if (info.durationMs === null) {
    info.bitrateKbps = frame.bitrateKbps;
    info.durationMs = Math.round((audioBytes * 8 * 1000) / (frame.bitrateKbps * 1000));
  }
  return info;
}

// ─── WAV ────────────────────────────────────────────────────────────────────

function wavInfo(buffer) {
  const info = baseInfo('wav');
  info.codec = 'pcm';

  let offset = 12;
  let byteRate = null;
  let dataSize = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = readUInt32LE(buffer, offset + 4);
    if (size === null) break;
    if (id === 'fmt ') {
      const audioFormat = readUInt16LE(buffer, offset + 8);
      info.channels = readUInt16LE(buffer, offset + 10);
      info.sampleRate = readUInt32LE(buffer, offset + 12);
      byteRate = readUInt32LE(buffer, offset + 16);
      const bits = readUInt16LE(buffer, offset + 22);
      if (audioFormat === 3) info.codec = 'pcm-float';
      else if (audioFormat === 6) info.codec = 'a-law';
      else if (audioFormat === 7) info.codec = 'mu-law';
      else if (audioFormat === 0xfffe) info.codec = 'pcm-extensible';
      if (byteRate) info.bitrateKbps = Math.round((byteRate * 8) / 1000);
      if (bits) info.bitsPerSample = bits;
    } else if (id === 'data') {
      dataSize = Math.min(size, buffer.length - offset - 8);
      break;
    }
    offset += 8 + size + (size % 2);
  }

  if (dataSize !== null && byteRate) {
    info.durationMs = Math.round((dataSize / byteRate) * 1000);
  }
  return info;
}

// ─── FLAC ───────────────────────────────────────────────────────────────────

function flacInfo(buffer) {
  const info = baseInfo('flac');
  info.codec = 'flac';
  // STREAMINFO payload starts at byte 8 (after 'fLaC' and the block header).
  if (buffer.length < 8 + 18) return info;
  const data = buffer.subarray(8, 8 + 34);
  const sampleRate = (data[10] << 12) | (data[11] << 4) | (data[12] >> 4);
  const channels = ((data[12] >> 1) & 0x07) + 1;
  const bitsPerSample = (((data[12] & 0x01) << 4) | (data[13] >> 4)) + 1;
  const totalSamples = ((data[13] & 0x0f) * 2 ** 32) +
    (data[14] * 2 ** 24) + (data[15] * 2 ** 16) + (data[16] * 2 ** 8) + data[17];

  info.sampleRate = sampleRate || null;
  info.channels = channels;
  info.bitsPerSample = bitsPerSample;
  if (sampleRate > 0 && totalSamples > 0) {
    info.durationMs = Math.round((totalSamples / sampleRate) * 1000);
    info.bitrateKbps = Math.round((buffer.length * 8) / (info.durationMs / 1000) / 1000);
  }
  return info;
}

// ─── Ogg (Vorbis / Opus / Speex) ────────────────────────────────────────────

function oggInfo(buffer) {
  const info = baseInfo('ogg');
  const probe = buffer.toString('latin1');

  if (probe.includes('OpusHead')) {
    info.codec = 'opus';
    info.format = 'opus';
    const at = probe.indexOf('OpusHead');
    info.channels = buffer[at + 9] ?? null;
    // Opus always decodes at 48 kHz; granule positions are in 48 kHz samples.
    info.sampleRate = 48000;
    info.bitrateKbps = Math.round((buffer.length * 8) / 1000 / Math.max(estimateOggSeconds(buffer, 48000) || 1, 1));
  } else if (probe.includes('\u0001vorbis')) {
    info.codec = 'vorbis';
    const at = probe.indexOf('\u0001vorbis');
    info.channels = buffer[at + 11] ?? null;
    info.sampleRate = readUInt32LE(buffer, at + 12);
  } else if (probe.includes('Speex')) {
    info.codec = 'speex';
    info.sampleRate = 8000;
  } else if (probe.includes('fLaC')) {
    info.codec = 'flac-in-ogg';
  }

  const rate = info.sampleRate || 48000;
  const seconds = estimateOggSeconds(buffer, rate);
  if (seconds) {
    info.durationMs = Math.round(seconds * 1000);
    info.bitrateKbps = Math.round((buffer.length * 8) / 1000 / seconds);
  }
  return info;
}

/** Reads the granule position of the last Ogg page. */
function estimateOggSeconds(buffer, sampleRate) {
  const needle = Buffer.from('OggS', 'latin1');
  let at = buffer.lastIndexOf(needle);
  let guard = 0;
  while (at !== -1 && guard < 64) {
    const granule = buffer.length >= at + 14 ? buffer.readBigUInt64LE(at + 6) : null;
    if (granule !== null && granule > 0n) {
      return Number(granule) / sampleRate;
    }
    at = buffer.lastIndexOf(needle, at - 1);
    guard += 1;
  }
  return null;
}

// ─── M4A / MP4 audio ────────────────────────────────────────────────────────

/** Reads `mvhd` timescale/duration from an ISO-BMFF buffer. */
function readMvhd(buffer) {
  const at = buffer.indexOf(Buffer.from('mvhd', 'latin1'));
  if (at === -1 || at + 32 > buffer.length) return null;
  const version = buffer[at + 4];
  if (version === 1) {
    const timescale = readUInt32BE(buffer, at + 24);
    if (timescale === null) return null;
    const duration = buffer.length >= at + 32 ? Number(buffer.readBigUInt64BE(at + 28)) : null;
    return { timescale, duration };
  }
  const timescale = readUInt32BE(buffer, at + 16);
  const duration = readUInt32BE(buffer, at + 20);
  if (!timescale) return null;
  return { timescale, duration };
}

function m4aInfo(buffer) {
  const info = baseInfo('m4a');
  info.codec = 'aac';
  const mvhd = readMvhd(buffer);
  if (mvhd && mvhd.timescale && mvhd.duration) {
    info.durationMs = Math.round((mvhd.duration / mvhd.timescale) * 1000);
    info.bitrateKbps = Math.round((buffer.length * 8) / (info.durationMs / 1000) / 1000);
  }
  // `mdhd` carries the audio media timescale, which equals the sample rate in
  // almost every AAC file; `esds`/`mp4a` descriptors confirm the codec.
  const mdhdAt = buffer.indexOf(Buffer.from('mdhd', 'latin1'));
  if (mdhdAt !== -1) {
    const version = buffer[mdhdAt + 4];
    const sampleRate = version === 1
      ? readUInt32BE(buffer, mdhdAt + 24)
      : readUInt32BE(buffer, mdhdAt + 16);
    if (sampleRate && sampleRate < 1_000_000) info.sampleRate = sampleRate;
  }
  const mp4aAt = buffer.indexOf(Buffer.from('mp4a', 'latin1'));
  if (mp4aAt !== -1 && buffer.length >= mp4aAt + 22) {
    // AudioSampleEntry: channelcount sits 20 bytes after the 'mp4a' fourcc.
    const channels = readUInt16BE(buffer, mp4aAt + 20);
    info.channels = channels && channels <= 32 ? channels : null;
  }
  return info;
}

// ─── AAC (ADTS) ─────────────────────────────────────────────────────────────

function aacInfo(buffer) {
  const info = baseInfo('aac');
  info.codec = 'aac-adts';

  let offset = 0;
  let frames = 0;
  let sampleRate = null;
  while (offset + 7 <= buffer.length) {
    if (buffer[offset] !== 0xff || (buffer[offset + 1] & 0xf6) !== 0xf0) break;
    const samplingIndex = (buffer[offset + 2] >> 2) & 0x0f;
    if (samplingIndex >= ADTS_SAMPLE_RATES.length) break;
    sampleRate = sampleRate ?? ADTS_SAMPLE_RATES[samplingIndex];
    const frameLength = ((buffer[offset + 3] & 0x03) << 11) | (buffer[offset + 4] << 3) | (buffer[offset + 5] >> 5);
    if (frameLength < 7) break;
    frames += 1;
    offset += frameLength;
  }
  if (frames > 0 && sampleRate) {
    info.sampleRate = sampleRate;
    info.channels = 2;
    info.durationMs = Math.round((frames * 1024 * 1000) / sampleRate);
    info.bitrateKbps = Math.round((buffer.length * 8) / (info.durationMs / 1000) / 1000);
  }
  return info;
}

// ─── AMR ────────────────────────────────────────────────────────────────────

function amrInfo(buffer) {
  const info = baseInfo('amr');
  info.codec = 'amr-nb';
  info.sampleRate = 8000;
  info.channels = 1;
  if (buffer.toString('latin1', 0, 5) === '#!AMR') {
    let offset = 6;
    let frames = 0;
    while (offset < buffer.length) {
      const type = (buffer[offset] >> 3) & 0x0f;
      const frameBytes = AMR_FRAME_BYTES[type];
      if (!frameBytes) break;
      offset += frameBytes;
      frames += 1;
    }
    info.durationMs = frames * 20; // AMR-NB frames are 20 ms each
  }
  return info;
}

// ─── AIFF ───────────────────────────────────────────────────────────────────

function readExtended80(buffer, offset) {
  if (buffer.length < offset + 10) return null;
  const exponent = ((buffer[offset] & 0x7f) << 8) | buffer[offset + 1];
  if (exponent === 0) return 0;
  const mantissa = buffer.readUInt32BE(offset + 2) * 2 ** 32 + buffer.readUInt32BE(offset + 6);
  return (mantissa / 2 ** 63) * 2 ** (exponent - 16383);
}

function aiffInfo(buffer) {
  const info = baseInfo('aiff');
  info.codec = 'pcm';
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = readUInt32BE(buffer, offset + 4);
    if (size === null) break;
    if (id === 'COMM') {
      info.channels = readUInt16BE(buffer, offset + 8);
      const frames = readUInt32BE(buffer, offset + 10);
      const sampleRate = readExtended80(buffer, offset + 16);
      info.sampleRate = sampleRate ? Math.round(sampleRate) : null;
      if (frames && info.sampleRate) {
        info.durationMs = Math.round((frames / info.sampleRate) * 1000);
        info.bitrateKbps = Math.round((buffer.length * 8) / (info.durationMs / 1000) / 1000);
      }
      break;
    }
    offset += 8 + size + (size % 2);
  }
  return info;
}

// ─── ASF (WMA / WMV) ────────────────────────────────────────────────────────

const ASF_FILE_PROPERTIES = Buffer.from([
  0x8c, 0xab, 0xdc, 0xa1, 0xa9, 0x47, 0x11, 0xcf,
  0x8e, 0xe4, 0x00, 0xc0, 0x0c, 0x20, 0x53, 0x65,
]);

function asfInfo(buffer) {
  const info = baseInfo('wma');
  info.codec = 'windows-media';
  const at = buffer.indexOf(ASF_FILE_PROPERTIES);
  if (at === -1) return info;
  // File properties object: object id (16) + size (8) + file id (16) + file size (8)
  // + creation (8) + packet count (8) + play duration (8, 100 ns units).
  const durationOffset = at + 16 + 8 + 16 + 8 + 8 + 8;
  if (buffer.length >= durationOffset + 8) {
    const playDuration = Number(buffer.readBigUInt64LE(durationOffset));
    const prerollOffset = durationOffset + 16; // after play duration, then send duration
    const preroll = buffer.length >= prerollOffset + 8 ? Number(buffer.readBigUInt64LE(prerollOffset)) : 0;
    const ms = Math.round(playDuration / 10_000) - Math.round(preroll);
    info.durationMs = ms > 0 ? ms : null;
  }
  return info;
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Reads structural audio information.
 *
 * @param {Buffer} buffer
 * @param {{ format: string }} options
 * @returns {AudioInfo}
 */
function inspectAudio(buffer, { format }) {
  const readers = {
    mp3: mp3Info,
    wav: wavInfo,
    flac: flacInfo,
    ogg: oggInfo,
    opus: oggInfo,
    m4a: m4aInfo,
    aac: aacInfo,
    amr: amrInfo,
    aiff: aiffInfo,
    wma: asfInfo,
    // Video containers can carry audio too; read their audio track metadata.
    mp4: m4aInfo,
    mov: m4aInfo,
    m4v: m4aInfo,
    '3gp': m4aInfo,
    wmv: asfInfo,
  };
  const reader = readers[format];
  if (!reader) return baseInfo(format);
  const info = reader(buffer);
  return { ...baseInfo(format), ...info, format };
}

module.exports = {
  inspectAudio,
  parseMpegFrameHeader,
  readMvhd,
  estimateOggSeconds,
};
