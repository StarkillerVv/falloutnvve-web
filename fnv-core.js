/*
 * fnv-core.js - FalloutNV VE save parser/editor core library.
 *
 * Client-side port of the FalloutNV VE (Fallout3VE) C# parser:
 *   - Fallout3VE/Offsets.cs   (OffsetsClass offset finding)
 *   - Fallout3VE/Savegame.cs  (Savegame.break_down field slicing)
 *   - Fallout3VE/Fallout3VE.cs (fork raw-mode detection, save_file write set)
 *   - XLib Conv / ByteFunctions semantics as verified against XLib.dll.
 *
 * Dependency-free, no DOM use. Works in a browser (window.FNVCore) and in
 * Node (module.exports).
 *
 * Faithfulness notes: several upstream quirks are replicated on purpose and
 * flagged at the relevant code site. Do not "fix" them; the C# app behaves
 * the same way and read/write stay self-consistent.
 */
(function () {
  'use strict';

  var PIPE = 0x7C; // '|', the field delimiter used throughout the format

  // 18-byte load-order / FormID anchor: "|\x0D\x00|FalloutNV.esm|"
  // (Offsets.cs set_load_offsets / set_fid_offests)
  var HDR_PATTERN = [
    0x7C, 0x0D, 0x00, 0x7C, 0x46, 0x61, 0x6C, 0x6C, 0x6F, 0x75, 0x74, 0x4E,
    0x56, 0x2E, 0x65, 0x73, 0x6D, 0x7C
  ];

  // Stat block anchor: '|' + LE float32 bytes of pi + '|'
  // (Offsets.cs set_statstart)
  var STAT_PATTERN = [0x7C, 0xF4, 0x0F, 0x49, 0x40, 0x7C];

  var RAW_MAGIC = 'FO3SAVEGAME'; // 11 ASCII bytes (MiscFunctions.valid_file_header)

  /* ------------------------------------------------------------------ *
   * XLib ByteFunctions replication (verified semantics, conv-spec)     *
   * ------------------------------------------------------------------ */

  // BytePeice(data, start, length): always returns exactly `length` bytes;
  // bytes past the end of data are zero, never truncated, never an error.
  // Negative start or length throws (C#: IndexOutOfRange / Overflow).
  function bytePeice(data, start, length) {
    if (length < 0) throw new RangeError('BytePeice: negative length');
    if (start < 0) throw new RangeError('BytePeice: negative start');
    var out = new Uint8Array(length);
    var n = Math.min(length, data.length - start);
    if (n > 0) out.set(data.subarray(start, start + n));
    return out;
  }

  // ByteSearchFirst: scans i = start while i < H - N (strict), so a needle
  // ending exactly at EOF is NOT found. Returns 0 on miss, never -1.
  function byteSearchFirst(hay, needle, start) {
    if (start < 0) throw new RangeError('ByteSearchFirst: negative start');
    for (var i = start; i < hay.length - needle.length; i++) {
      var ok = true;
      for (var j = 0; j < needle.length; j++) {
        if (hay[i + j] !== needle[j]) { ok = false; break; }
      }
      if (ok) return i;
    }
    return 0;
  }

  // ByteSearchLast: same scan range as ByteSearchFirst, but keeps scanning
  // and returns the last match in range, or 0 on miss.
  function byteSearchLast(hay, needle, start) {
    if (start < 0) throw new RangeError('ByteSearchLast: negative start');
    var result = 0;
    for (var i = start; i < hay.length - needle.length; i++) {
      var ok = true;
      for (var j = 0; j < needle.length; j++) {
        if (hay[i + j] !== needle[j]) { ok = false; break; }
      }
      if (ok) result = i;
    }
    return result;
  }

  // ByteSearchAll: same scan range, returns every match index ascending,
  // or an empty array on miss.
  function byteSearchAll(hay, needle, start) {
    if (start < 0) throw new RangeError('ByteSearchAll: negative start');
    var out = [];
    for (var i = start; i < hay.length - needle.length; i++) {
      var ok = true;
      for (var j = 0; j < needle.length; j++) {
        if (hay[i + j] !== needle[j]) { ok = false; break; }
      }
      if (ok) out.push(i);
    }
    return out;
  }

  // ByteSearchFirstReverse: checks positions p = start down to N + 1
  // (positions <= needle.length are never checked), returns 0 on miss.
  // C# trap replicated: start == 0 is replaced by hay.length, and any start
  // with start + N > hay.length throws on the first probe
  // (IndexOutOfRangeException in the DLL, probe-verified).
  function byteSearchFirstReverse(hay, needle, start) {
    var p = (start === 0) ? hay.length : start;
    if (p + needle.length > hay.length) {
      throw new RangeError('ByteSearchFirstReverse: start out of range');
    }
    while (p > needle.length) {
      var ok = true;
      for (var j = 0; j < needle.length; j++) {
        if (hay[p + j] !== needle[j]) { ok = false; break; }
      }
      if (ok) return p;
      p--;
    }
    return 0;
  }

  // SwapEndian: reverses the whole array in place and returns it.
  function swapEndian(bytes) {
    bytes.reverse();
    return bytes;
  }

  // HexToBytes: strips all " ", "-", "0x", "0X" in that order, prepends "0"
  // if the remaining length is odd, then parses hex pairs.
  function hexToBytes(str) {
    var s = String(str).split(' ').join('')
      .split('-').join('')
      .split('0x').join('')
      .split('0X').join('');
    if (s.length % 2 === 1) s = '0' + s;
    var out = new Uint8Array(s.length / 2);
    for (var i = 0; i < out.length; i++) {
      var v = parseInt(s.substr(i * 2, 2), 16);
      if (isNaN(v)) throw new Error('HexToBytes: invalid hex string');
      out[i] = v;
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * XLib Conv replication                                              *
   *                                                                    *
   * Conv readers reverse the WHOLE input array first when the flag is *
   * true, then do a native (little-endian) load with no length check.  *
   * Undersized arrays behave as if zero-padded on the right after the  *
   * optional reversal; oversized arrays contribute only the bytes the  *
   * load needs (the first N after the optional reversal).              *
   * ------------------------------------------------------------------ */
  function convRead(bytes, swap, size, getter) {
    var b = Uint8Array.from(bytes); // copy: the C# swap mutates the caller array
    if (swap) b.reverse();
    var padded = new Uint8Array(size);
    padded.set(b.subarray(0, size));
    return new DataView(padded.buffer)[getter](0, true);
  }

  function convToInt32(bytes, bigEndian) {
    return convRead(bytes, bigEndian, 4, 'getInt32');
  }

  function convToInt16(bytes, bigEndian) {
    return convRead(bytes, bigEndian, 2, 'getInt16');
  }

  // BitConverter.ToInt32(byte[], start): little-endian, bounds checked.
  function bitConverterToInt32(data, start) {
    if (start < 0 || start + 4 > data.length) {
      throw new RangeError('BitConverter.ToInt32: offset out of range');
    }
    return new DataView(data.buffer, data.byteOffset, data.byteLength)
      .getInt32(start, true);
  }

  // int.ToString("X6"): uppercase hex, zero-padded to at least 6 digits.
  function toStringX6(value) {
    var s = (value >>> 0).toString(16).toUpperCase();
    while (s.length < 6) s = '0' + s;
    return s;
  }

  /* ------------------------------------------------------------------ *
   * Text decoding                                                      *
   * ------------------------------------------------------------------ */

  // Encoding.ASCII.GetString: bytes 0x00-0x7F map to themselves, anything
  // above becomes '?'. Used for the header split and the load order.
  function asciiDecode(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i] < 0x80 ? bytes[i] : 0x3F);
    }
    return out;
  }

  // Encoding.Default.GetString on a Western Windows install is the ANSI
  // code page (Windows-1252). Only used for the player name in
  // Offsets.cs get_name(); for the ASCII names in real saves this matches
  // asciiDecode. Approximated here as Latin-1, which agrees with
  // Windows-1252 for every byte except 0x80-0x9F.
  function defaultDecode(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * detectKind                                                         *
   *                                                                    *
   * Fork detection in Fallout3VE.cs load_file(): reads up to 11 header *
   * bytes; STFS if at least 4 bytes and the text starts with "CON ",   *
   * "LIVE" or "PIRS"; raw if at least 11 bytes and it starts with      *
   * "FO3SAVEGAME"; otherwise rejected. Short files follow the same     *
   * length guards (a 10-byte "FO3SAVEGA" file is invalid, "CONX" is    *
   * invalid because "CON " includes the trailing space).              *
   * ------------------------------------------------------------------ */
  function startsWithBytes(bytes, text) {
    if (bytes.length < text.length) return false;
    for (var i = 0; i < text.length; i++) {
      if (bytes[i] !== text.charCodeAt(i)) return false;
    }
    return true;
  }

  function detectKind(bytes) {
    if (!bytes || typeof bytes.length !== 'number') return 'invalid';
    var isStfs = bytes.length >= 4 && (
      startsWithBytes(bytes, 'CON ') ||
      startsWithBytes(bytes, 'LIVE') ||
      startsWithBytes(bytes, 'PIRS'));
    if (isStfs) return 'stfs';
    var isRaw = bytes.length >= 11 && startsWithBytes(bytes, RAW_MAGIC);
    if (isRaw) return 'raw';
    return 'invalid';
  }

  /* ------------------------------------------------------------------ *
   * OffsetsClass replication (Offsets.cs load_offsets, exact order)    *
   * ------------------------------------------------------------------ */

  // get_name(): scans only the first 500 bytes; start/stop are assigned on
  // every loop iteration while count == 5 / count == 6, so the net effect
  // is the field between the 6th and 7th '|' (header field index 6). The
  // literal loop is replicated, per Offsets.cs.
  function getNameBytes(data) {
    var start = 0, stop = 0, count = 0;
    for (var x = 0; x < 500; x++) {
      if (x >= data.length) {
        throw new RangeError('get_name: save is shorter than 500 bytes');
      }
      if (data[x] === PIPE) count++;
      if (count === 5) start = x;
      if (count === 6) stop = x;
    }
    // BytePeice throws on the negative length produced when the 6th or 7th
    // delimiter is missing from the window, exactly as in C#.
    return bytePeice(data, start + 2, stop - start - 1);
  }

  // fid_array() from Offsets.cs, with the web-port directive applied: the
  // C# code pops a "Are you currently using the Pimp-Boy?" dialog on every
  // load. The hardcoded branch here is the No / normal Pip-Boy branch:
  // first index of 0x00015038 (pipboy), falling through to 0 if absent.
  // The table array is built exactly like the C# one: index 0 holds the
  // identifier count itself, because the slice starts at the count field.
  function buildFidArray(data, offsets) {
    var identifiers = bitConverterToInt32(data, offsets.sizeFormid);
    var fidData = bytePeice(data, offsets.sizeFormid,
      offsets.endFormid - offsets.sizeFormid);
    var arr = new Array(identifiers);
    for (var x = 0; x < arr.length; x++) {
      arr[x] = bitConverterToInt32(fidData, x * 0x4);
    }
    return arr;
  }

  function fidArrayIndex(data, offsets) {
    var arr = buildFidArray(data, offsets);
    for (var x = 0; x < arr.length; x++) {
      if (arr[x] === 0x00015038) return x; // 0x00015038 = pipboy (Offsets.cs)
    }
    return 0;
  }

  function computeOffsets(data) {
    var o = {};

    // 1. set_level_offset(): plevel = index of the 9th '|' + 1. The for
    // loop post-increments on every iteration, matched here.
    o.playerLevel = 0;
    var y = 0;
    while (y < 9) {
      if (o.playerLevel >= data.length) {
        throw new RangeError('set_level_offset: fewer than 9 header delimiters');
      }
      if (data[o.playerLevel] === PIPE) y++;
      o.playerLevel++;
    }

    // 2. set_name_offsets(): name_first / name_last are occurrences [0]
    // and [1] of the name in the whole file (not the last occurrence).
    var nameBytes = getNameBytes(data);
    // The C# call is the string overload of ByteSearchAll: each character
    // is truncated to its low byte. Searching the raw extracted bytes is
    // equivalent for the names this produces (Encoding.Default round trip).
    var nameOffsets = byteSearchAll(data, nameBytes, 0);
    if (nameOffsets.length < 2) {
      throw new Error('set_name_offsets: player name occurs fewer than 2 times');
    }
    o.nameFirst = nameOffsets[0];
    o.nameLast = nameOffsets[1];

    // 3. set_load_offsets()
    o.loadOrderOffset = byteSearchFirst(data, HDR_PATTERN, 0);

    // 4. set_statstart()
    o.statStartOffset = byteSearchFirst(data, STAT_PATTERN, 0);
    var statstart = o.statStartOffset;

    // 5. set_special_offests(): 7 consecutive bytes ending 5 bytes before
    // name_last, starting at name_last - 0x0B, in STR..LUC order.
    o.specialStr = o.nameLast - 0x0B;
    o.specialPer = o.nameLast - 0x0A;
    o.specialEnd = o.nameLast - 0x09;
    o.specialCha = o.nameLast - 0x08;
    o.specialInt = o.nameLast - 0x07;
    o.specialAgi = o.nameLast - 0x06;
    o.specialLuc = o.nameLast - 0x05;

    // 6. set_fid_offests()
    var headOffset = byteSearchFirst(data, HDR_PATTERN, 0);
    // Conv.ToInt32 on a 1-byte array: the endian flag is a no-op, value is
    // the byte itself (conv-spec undersized emulation).
    var addonCount = convToInt32(bytePeice(data, headOffset - 0x1, 1), true);
    var pipesToWalk = (addonCount * 2) + 1;
    var walked = 0;
    while (walked < pipesToWalk) {
      if (headOffset >= data.length) {
        throw new RangeError('set_fid_offests: delimiter walk ran off the end');
      }
      if (data[headOffset] === PIPE) walked++;
      headOffset++;
    }
    // The File Location Table starts at this walked position: its first
    // stored uint32 is the formIDArray value read below.
    o.fltOffset = headOffset;
    // Misnomer kept from C#: size_formid is an absolute file offset (the
    // offset of the FormID table count field), not a size.
    o.sizeFormid = convToInt32(bytePeice(data, headOffset, 0x4), false);
    o.beginFormid = o.sizeFormid + 0x4;
    var identifiers = bitConverterToInt32(data, o.sizeFormid);
    if (identifiers < 0 || identifiers > data.length) {
      // Guard only against absurd allocations on corrupt input; the C#
      // would attempt the same allocation and fail.
      throw new Error('set_fid_offests: implausible FormID identifier count ' + identifiers);
    }
    o.endFormid = o.beginFormid + (identifiers * 0x4);
    o.playerData = convToInt32(bytePeice(data, headOffset + 0xC, 0x4), false);

    // 7. set_inv_offsets(): the end anchor is built from the Pip-Boy table
    // index via HexToBytes("7C" + idx.ToString("X6") + "7C").
    var noff = hexToBytes('7C' + toStringX6(fidArrayIndex(data, o)) + '7C');
    o.inventoryEnd = byteSearchLast(data, noff, 0);
    o.inventoryBegin = byteSearchFirstReverse(data,
      [0x7C, 0x00, 0x00, 0x80, 0x3F], o.inventoryEnd);
    o.inventoryFitem = 0; // C# default if the scan finds nothing
    for (var x = o.inventoryBegin; x < data.length; x++) {
      if (data[x] === PIPE && data[x + 4] === PIPE && data[x + 9] === PIPE) {
        o.inventoryFitem = x;
        break;
      }
    }
    o.inventoryEitem = byteSearchFirst(data,
      [0x7C, 0x00, 0x00, 0x00, 0x7C], o.inventoryFitem) - 0x15;

    // 8-19, 22-24. Stat-relative offsets: every one is statstart - C with
    // the ACTIVE constants from Offsets.cs (the commented-out predecessors,
    // mostly active + 2, are not used).
    o.experiance = statstart - 0x02AC; // sic: author's spelling
    o.cweight = statstart - 0x02DF;
    o.health = statstart - 0x02D0;
    o.actionpoints = statstart - 0x02E4;
    o.damageRes = statstart - 0x02C6;
    o.crit = statstart - 0x02D5;
    // Quirk (Savegame.cs / fields-spec): the numeric karma field starts 1
    // byte before XP, so the two 4-byte fields share 3 bytes. Replicated.
    o.karma = statstart - 0x02AD;
    o.radResist = statstart - 0x02BC;
    o.playerSpeed = statstart - 0x02B7;
    o.playerReload = statstart - 0x02EE;
    o.playerThrow = statstart - 0x0307;
    o.playerSize = statstart - 0x002F;
    o.playerH20 = statstart - 0x01B3;
    o.playerSleep = statstart - 0x01A9;
    o.playerDamagetol = statstart - 0x01A4;

    // 20. set_skills_offsets(). Quirk kept: energy weapons (-0x03A8) and
    // barter (-0x0298) break the otherwise regular 5-byte cadence of the
    // skill cluster. These are the active C# values for read and write.
    o.barter = statstart - 0x0298;
    o.eweapons = statstart - 0x03A8;
    o.explo = statstart - 0x0273;
    o.guns = statstart - 0x0255;
    o.lockpick = statstart - 0x026E;
    o.medicine = statstart - 0x0269;
    o.melee = statstart - 0x0264;
    o.repair = statstart - 0x025F;
    o.science = statstart - 0x025A;
    o.sneak = statstart - 0x0250;
    o.speech = statstart - 0x024B;
    o.survival = statstart - 0x0246;
    o.unarmed = statstart - 0x0241;

    // 21. set_level2_offset(): reverse the 4 bytes at player_level and
    // search backwards from experiance for the reversed sequence.
    var tempBytel = bytePeice(data, o.playerLevel, 0x4);
    // The C# computes BitConverter.ToInt32(temp_bytel, 0) here and never
    // uses it; only the SwapEndian result feeds the search.
    o.playerLevel2 = byteSearchFirstReverse(data, swapEndian(tempBytel),
      o.experiance);

    return o;
  }

  /* ------------------------------------------------------------------ *
   * Savegame.break_down replication (field reads)                      *
   * ------------------------------------------------------------------ */

  // Header = bytes before the first 0xFF byte (Savegame.break_down).
  function readHeaderFields(data) {
    var size = 0;
    while (size < data.length && data[size] !== 0xFF) size++;
    if (size >= data.length) {
      throw new Error('read_header: no 0xFF header terminator found');
    }
    // Split the raw header bytes on '|' first, then ASCII-decode each
    // field. Equivalent to the C# ASCII decode + Split('|') for the text
    // fields, and it keeps field 9 (level) as its exact raw bytes.
    var fields = [];
    var fieldStart = 0;
    for (var i = 0; i < size; i++) {
      if (data[i] === PIPE) {
        fields.push(data.subarray(fieldStart, i));
        fieldStart = i + 1;
      }
    }
    fields.push(data.subarray(fieldStart, size));
    if (fields.length < 14) {
      throw new Error('read_header: header has fewer than 14 fields');
    }
    return {
      // read_header(): indices 6, 8, 11, 13 are text; index 9 is a binary
      // little-endian int32, NOT ASCII digits.
      name: asciiDecode(fields[6]),
      karma: asciiDecode(fields[8]),
      location: asciiDecode(fields[11]),
      time: asciiDecode(fields[13]),
      level: convToInt32(fields[9], false)
    };
  }

  // read_loadorder(): the region after the anchor is an interleaved
  // prefix|name|prefix|name list; every second token (odd indices) is a
  // plugin name, starting with FalloutNV.esm itself.
  function readLoadOrder(data, offsets) {
    var addonValue = convToInt32(
      bytePeice(data, offsets.loadOrderOffset - 0x01, 1), true);
    var maxCount = addonValue * 2;
    var count = 0, size = 0;
    var x = offsets.loadOrderOffset + 0x01;
    while (count < maxCount) {
      if (x >= data.length) {
        throw new RangeError('read_loadorder: scan ran off the end');
      }
      if (data[x] === PIPE) count++;
      x++;
      size++;
    }
    var region = bytePeice(data, offsets.loadOrderOffset + 0x01, size);
    var parts = asciiDecode(region).split('|');
    var seq = [];
    var oddIter = false;
    for (var i = 0; i < parts.length; i++) {
      if (oddIter) {
        seq.push(parts[i]);
        oddIter = false;
      } else {
        oddIter = true;
      }
    }
    return seq;
  }

  function readFloatAt(data, offset) {
    // Every stat/skill read is BytePeice(..., 4) decoded as LE float32
    // (BitConverter.ToSingle == Conv.ToSingle(..., false) for 4 bytes).
    return convRead(bytePeice(data, offset, 4), false, 4, 'getFloat32');
  }

  function readSpecialAt(data, offset) {
    // Conv.ToInt16(1-byte array, true): the undersized emulation yields
    // the unsigned byte value itself.
    return convToInt16(bytePeice(data, offset, 1), true);
  }

  // Skill keys in the API contract, paired with their OffsetsClass field.
  var SKILL_FIELDS = [
    ['barter', 'barter'],
    ['energyWeapons', 'eweapons'],
    ['explosives', 'explo'],
    ['guns', 'guns'],
    ['lockpick', 'lockpick'],
    ['medicine', 'medicine'],
    ['melee', 'melee'],
    ['repair', 'repair'],
    ['science', 'science'],
    ['sneak', 'sneak'],
    ['speech', 'speech'],
    ['survival', 'survival'],
    ['unarmed', 'unarmed']
  ];

  // Stat keys in the API contract, paired with their OffsetsClass field,
  // listed in save_file() write order (weight first, DT last).
  var STAT_FIELDS = [
    ['weight', 'cweight'],
    ['hp', 'health'],
    ['ap', 'actionpoints'],
    ['damageResist', 'damageRes'],
    ['radResist', 'radResist'],
    ['karmaValue', 'karma'],
    ['crit', 'crit'],
    ['speed', 'playerSpeed'],
    ['reload', 'playerReload'],
    ['throw', 'playerThrow'],
    ['size', 'playerSize'],
    ['h2o', 'playerH20'],
    ['sleep', 'playerSleep'],
    ['dt', 'playerDamagetol']
  ];

  var SPECIAL_OFFSET_FIELDS = [
    'specialStr', 'specialPer', 'specialEnd', 'specialCha',
    'specialInt', 'specialAgi', 'specialLuc'
  ];

  // Re-read the editable values from the working bytes, mirroring the
  // re-slicing break_down() does after every savegame_update(). Offsets
  // are NOT recomputed.
  function refreshFields(save) {
    var data = save.bytes;
    var o = save.offsets;
    var special = [];
    for (var i = 0; i < 7; i++) {
      special.push(readSpecialAt(data, o[SPECIAL_OFFSET_FIELDS[i]]));
    }
    save.special = special;
    var skills = {};
    for (var s = 0; s < SKILL_FIELDS.length; s++) {
      skills[SKILL_FIELDS[s][0]] = readFloatAt(data, o[SKILL_FIELDS[s][1]]);
    }
    save.skills = skills;
    var stats = {};
    for (var t = 0; t < STAT_FIELDS.length; t++) {
      stats[STAT_FIELDS[t][0]] = readFloatAt(data, o[STAT_FIELDS[t][1]]);
    }
    save.stats = stats;
    save.xp = readFloatAt(data, o.experiance);
  }

  /* ------------------------------------------------------------------ *
   * File Location Table and change form structure inspection           *
   *                                                                    *
   * This is the game-side structure our anchor scanner otherwise does  *
   * not read: the FLT holds stored absolute offsets and counts, and    *
   * every change form carries its own stored data length. Insertion    *
   * work must account for both, so this walk verifies them explicitly. *
   * parseSave does NOT depend on this; it is called only by code that  *
   * needs the full structural accounting.                              *
   * ------------------------------------------------------------------ */

  function readUint32LE(data, offset) {
    return new DataView(data.buffer, data.byteOffset, data.byteLength)
      .getUint32(offset, true);
  }

  function inspectStructure(save) {
    if (!save || !save.bytes || !save.offsets) {
      throw new Error('FNVCore.inspectStructure: invalid save object');
    }
    var data = save.bytes;
    var fltOffset = save.offsets.fltOffset;
    if (typeof fltOffset !== 'number' || fltOffset < 0) {
      throw new Error('FNVCore.inspectStructure: save has no FLT offset');
    }
    if (fltOffset + 32 > data.length) {
      throw new Error('FNVCore.inspectStructure: truncated file, ' +
        'File Location Table runs past end of file');
    }
    var flt = {
      formIDArray: readUint32LE(data, fltOffset + 0),
      history: readUint32LE(data, fltOffset + 4),
      globalData1: readUint32LE(data, fltOffset + 8),
      changeForms: readUint32LE(data, fltOffset + 12),
      globalData2: readUint32LE(data, fltOffset + 16),
      globalData1Count: readUint32LE(data, fltOffset + 20),
      globalData2Count: readUint32LE(data, fltOffset + 24),
      changeFormCount: readUint32LE(data, fltOffset + 28)
    };

    var forms = [];
    var pos = flt.changeForms;
    for (var i = 0; i < flt.changeFormCount; i++) {
      var offset = pos;
      // Header minimum: RefID 3, flags 4, type 1, version 1, length 1.
      if (offset + 10 > data.length) {
        throw new Error('FNVCore.inspectStructure: truncated file, ' +
          'change form ' + i + ' header runs past end of file');
      }
      var refId = (data[offset] << 16) | (data[offset + 1] << 8) |
        data[offset + 2];
      var flags = readUint32LE(data, offset + 3);
      var typeByte = data[offset + 7];
      var lengthSelector = typeByte >> 6;
      if (lengthSelector === 3) {
        throw new Error('FNVCore.inspectStructure: invalid length ' +
          'selector 3 in change form ' + i + ' at offset ' + offset);
      }
      var lengthFieldSize = [1, 2, 4][lengthSelector];
      var version = data[offset + 8];
      var lengthFieldOffset = offset + 9;
      if (lengthFieldOffset + lengthFieldSize > data.length) {
        throw new Error('FNVCore.inspectStructure: truncated file, ' +
          'change form ' + i + ' length field runs past end of file');
      }
      var dataLength;
      if (lengthFieldSize === 1) {
        dataLength = data[lengthFieldOffset];
      } else if (lengthFieldSize === 2) {
        dataLength = new DataView(data.buffer, data.byteOffset,
          data.byteLength).getUint16(lengthFieldOffset, true);
      } else {
        dataLength = readUint32LE(data, lengthFieldOffset);
      }
      var dataStart = lengthFieldOffset + lengthFieldSize;
      var dataEnd = dataStart + dataLength;
      if (dataEnd > data.length) {
        throw new Error('FNVCore.inspectStructure: truncated file, ' +
          'change form ' + i + ' data runs past end of file');
      }
      forms.push({
        index: i,
        offset: offset,
        refId: refId,
        flags: flags,
        typeByte: typeByte,
        saveType: typeByte & 0x3F,
        version: version,
        lengthSelector: lengthSelector,
        lengthFieldOffset: lengthFieldOffset,
        lengthFieldSize: lengthFieldSize,
        dataLength: dataLength,
        dataStart: dataStart,
        dataEnd: dataEnd
      });
      pos = dataEnd;
    }
    var walkEnd = pos;
    if (walkEnd !== flt.globalData2) {
      throw new Error('FNVCore.inspectStructure: change form walk ended ' +
        'at ' + walkEnd + ', expected the Global Data Table 2 offset ' +
        flt.globalData2);
    }

    if (!save.inventory) {
      throw new Error('FNVCore.inspectStructure: save has no inventory anchors');
    }
    var firstItem = save.inventory.firstItem;
    var endItem = save.inventory.endItem;
    var containing = [];
    for (var f = 0; f < forms.length; f++) {
      if (forms[f].dataStart <= firstItem && endItem <= forms[f].dataEnd) {
        containing.push(forms[f]);
      }
    }
    if (containing.length === 0) {
      throw new Error('FNVCore.inspectStructure: no change form contains ' +
        'the inventory slice [' + firstItem + ', ' + endItem + ']');
    }
    if (containing.length > 1) {
      throw new Error('FNVCore.inspectStructure: ambiguous change form ' +
        'for the inventory slice, ' + containing.length + ' forms contain it');
    }

    return {
      fltOffset: fltOffset,
      flt: flt,
      forms: forms,
      walkEnd: walkEnd,
      playerForm: containing[0]
    };
  }

  /* ------------------------------------------------------------------ *
   * Public API                                                         *
   * ------------------------------------------------------------------ */

  function parseSave(input) {
    if (!input || typeof input.length !== 'number') {
      throw new Error('FNVCore.parseSave: input must be a Uint8Array');
    }
    var kind = detectKind(input);
    if (kind === 'stfs') {
      throw new Error('FNVCore.parseSave: STFS container (CON /LIVE/PIRS) ' +
        'is not supported here; pass the extracted raw savegame.dat bytes');
    }
    if (kind !== 'raw') {
      throw new Error('FNVCore.parseSave: not a Fallout NV raw save ' +
        '(missing FO3SAVEGAME header)');
    }

    // Work on a copy: the caller's array is never mutated.
    var data = new Uint8Array(input);

    var offsets;
    try {
      offsets = computeOffsets(data);
    } catch (err) {
      throw new Error('FNVCore.parseSave: offset scan failed: ' +
        (err && err.message ? err.message : err));
    }

    var save = { bytes: data, offsets: offsets };
    try {
      var header = readHeaderFields(data);
      save.name = header.name;
      save.location = header.location;
      save.karma = header.karma; // header karma STRING (split index 8)
      save.time = header.time;
      save.level = header.level;

      save.loadOrder = readLoadOrder(data, offsets);

      // FormID table, built exactly like FormIDTable.build_fid_table and
      // OffsetsClass.fid_array: index 0 = the identifier count itself.
      var count = bitConverterToInt32(data, offsets.sizeFormid);
      var table = buildFidArray(data, offsets);
      save.formid = {
        sizeFormid: offsets.sizeFormid,
        count: count,
        start: offsets.beginFormid,
        end: offsets.endFormid,
        table: table
      };
      save.playerDataOffset = offsets.playerData;
      save.inventory = {
        start: offsets.inventoryBegin,
        end: offsets.inventoryEnd,
        firstItem: offsets.inventoryFitem,
        endItem: offsets.inventoryEitem
      };

      refreshFields(save);
    } catch (err) {
      throw new Error('FNVCore.parseSave: field parse failed: ' +
        (err && err.message ? err.message : err));
    }
    return save;
  }

  // Savegame.savegame_update(offset, data): in-place overwrite, same
  // length; silently does nothing (returns false) if the write would not
  // fit entirely in the buffer.
  function savegameUpdate(save, offset, bytes) {
    if (save.bytes.length < offset + bytes.length) return false;
    if (offset < 0) return false;
    save.bytes.set(bytes, offset);
    return true;
  }

  function float32Bytes(value) {
    var buf = new Uint8Array(4);
    new DataView(buf.buffer).setFloat32(0, Math.fround(value), true);
    return buf;
  }

  // applyEdits replicates Fallout3VE.save_file()'s write set and order:
  // SPECIAL (one 7-byte write), then the 13 skills in C# order, then the
  // 14 extra stats in C# order, then XP last. Order is observable because
  // the numeric karma field overlaps the XP field by 3 bytes.
  // Only the fields present in `edits` are written (partial edits are
  // fine); unedited fields keep their current bytes.
  function applyEdits(save, edits) {
    if (!save || !save.bytes || !save.offsets) {
      throw new Error('FNVCore.applyEdits: invalid save object');
    }
    if (!edits) return save;
    var o = save.offsets;

    // Block 1: SPECIAL. Per attribute the C# casts the value to int16,
    // takes BitConverter.GetBytes(short) and keeps only buffer[0], the
    // low byte. One 7-byte write at offsets.special_str.
    if (edits.special !== undefined && edits.special !== null) {
      if (!edits.special || edits.special.length !== 7) {
        throw new Error('FNVCore.applyEdits: edits.special must be an array of 7 numbers');
      }
      var specialArray = new Uint8Array(7);
      for (var i = 0; i < 7; i++) {
        specialArray[i] = Math.trunc(edits.special[i]) & 0xFF;
      }
      savegameUpdate(save, o.specialStr, specialArray);
    }

    // Block 2: skills, in save_file() order: Barter, Energy Weapons,
    // Explosives, Guns, Lockpick, Medicine, Melee, Repair, Science,
    // Sneak, Speech, Survival, Unarmed. 4-byte LE float32 each.
    if (edits.skills) {
      for (var s = 0; s < SKILL_FIELDS.length; s++) {
        var sKey = SKILL_FIELDS[s][0];
        if (edits.skills[sKey] !== undefined) {
          savegameUpdate(save, o[SKILL_FIELDS[s][1]],
            float32Bytes(edits.skills[sKey]));
        }
      }
    }

    // Block 3: extra stats, in save_file() order: weight, HP, AP, DR,
    // rad resist, karma (numeric), crit, speed, reload, throw, size,
    // H2O, sleep, DT. 4-byte LE float32 each.
    if (edits.stats) {
      for (var t = 0; t < STAT_FIELDS.length; t++) {
        var tKey = STAT_FIELDS[t][0];
        if (edits.stats[tKey] !== undefined) {
          savegameUpdate(save, o[STAT_FIELDS[t][1]],
            float32Bytes(edits.stats[tKey]));
        }
      }
    }

    // Block 4: XP, last. Quirk replicated from save_file(): a negative
    // entered value stores (current stored XP float - entered value),
    // i.e. it adds the magnitude. The current float is re-read here,
    // after the earlier writes, mirroring savegame_update's break_down
    // refresh between blocks (the karma write above can have changed
    // the XP bytes through the overlap).
    if (edits.xp !== undefined) {
      var xp = Math.fround(edits.xp);
      if (xp < 0) {
        var currentXp = readFloatAt(save.bytes, o.experiance);
        xp = Math.fround(currentXp - xp);
      }
      savegameUpdate(save, o.experiance, float32Bytes(xp));
    }

    // Mirror savegame_update's re-parse: refresh the editable values from
    // the mutated bytes without recomputing offsets.
    refreshFields(save);
    return save;
  }

  function serializeSave(save) {
    if (!save || !save.bytes) {
      throw new Error('FNVCore.serializeSave: invalid save object');
    }
    return save.bytes;
  }

  var FNVCore = {
    detectKind: detectKind,
    parseSave: parseSave,
    applyEdits: applyEdits,
    serializeSave: serializeSave,
    inspectStructure: inspectStructure
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = FNVCore;
  }
  if (typeof window !== 'undefined') {
    window.FNVCore = FNVCore;
  }
  if (typeof globalThis !== 'undefined') {
    globalThis.FNVCore = FNVCore;
  }
})();
