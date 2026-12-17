/*
 * fnv-inventory.js - FalloutNV VE web port: inventory module.
 *
 * Dependency-free. Works in the browser (window.FNVInventory) and in Node
 * (module.exports). It is a faithful port of the inventory parts of the
 * desktop FalloutNV VE (C#):
 *   - Items.cs        ItemsClass.process_inventory / parse_item /
 *                     tokenize_items (record parsing)
 *   - Fallout3VE.cs   load_items, update_item_qty, update_item_cdn
 *   - Savegame.cs     savegame_update, savegame_cdnupdate (write helpers)
 *   - Database.cs     DatabaseClass lookup + DLC load-order prefix remap
 *                     (name and type resolution)
 *
 * It builds only on the core save object produced by fnv-core.js:
 *   save.bytes                        mutable working Uint8Array
 *   save.formid.table                 FormID table; index 0 is the count
 *                                     word itself, exactly like the C#
 *                                     FormIDTable (FormID.cs). Do not
 *                                     "fix" that shift: item SIDs index
 *                                     this table as-is.
 *   save.formid.{sizeFormid,count,start,end}
 *   save.loadOrder                    array of plugin names, in load order
 *   save.inventory.{start,end,firstItem,endItem}
 *                                     inventory anchors; the item slice is
 *                                     bytes[firstItem .. endItem), which is
 *                                     what Savegame.break_down slices as
 *                                     savegame_pinventory.
 *
 * Database lookup API (the choice made for this module):
 *   - itemdb.json is a plain grouped object:
 *       { "falloutnv": { "001234AB": {"type":"WEAP","name":"..."} }, ... }
 *     with the raw, un-remapped FormID keys from the .db files.
 *   - loadItemDb(jsonObject) wraps that object in a db handle. It is the
 *     canonical way to build a db, but resolveNames and dbLookup also
 *     accept the raw grouped object directly (the page passes the fetched
 *     JSON straight to resolveNames).
 *   - dbLookup(db, fid, loadOrder) resolves one FormID (number or 8-char
 *     hex string) to { type, name, number }, applying the Database.cs DLC
 *     prefix remap for the given load order (array of plugin names, as in
 *     save.loadOrder). Without a load order, no remap is applied, matching
 *     the parameterless DatabaseClass constructor.
 *   - resolveNames(items, save, db) attaches name/type to every parsed
 *     item in place, using save.loadOrder for the remap.
 *
 * Scope note: FormID swap (Fallout3VE.update_item_fid /
 * Savegame.savegame_fidupdate) is deliberately NOT exposed here. The
 * shipped scope is parsing plus quantity and condition editing.
 *
 * No em dash characters are used in this file, per project style.
 */
(function (global) {
  'use strict';

  var PIPE = 0x7C;    // '|', the record delimiter everywhere in the format
  var PERCENT = 0x25; // '%', second byte of the condition marker

  // ---------------------------------------------------------------------
  // Small helpers mirroring XLib (see the Conv/ByteFunctions spec).
  // ---------------------------------------------------------------------

  // ByteFunctions.BytePeice: always returns exactly `length` bytes, zero
  // padded past the end of the source instead of throwing or truncating.
  function bytePeice(data, start, length) {
    if (length < 0) throw new RangeError('BytePeice: negative length');
    if (start < 0) throw new RangeError('BytePeice: negative start');
    var out = new Uint8Array(length);
    var n = Math.min(length, data.length - start);
    if (n > 0) out.set(data.subarray(start, start + n));
    return out;
  }

  function dataViewOf(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  // Conv.ToInt32(bytes, false) on an exact 4-byte piece: little-endian.
  function convInt32LE(piece) {
    return new DataView(piece.buffer, piece.byteOffset, piece.byteLength).getInt32(0, true);
  }

  // Conv.ToSingle(bytes, false) on an exact 4-byte piece: little-endian.
  function convSingleLE(piece) {
    return new DataView(piece.buffer, piece.byteOffset, piece.byteLength).getFloat32(0, true);
  }

  // ---------------------------------------------------------------------
  // Parsing: Items.cs ItemsClass.
  // ---------------------------------------------------------------------

  // ItemsClass.tokenize_items: a token starts at every x where
  // data[x] is 0x7C, data[x+1..x+3] are not 0x7C, and data[x+4] is 0x7C.
  // After a match the scan skips ahead 4. When fewer than 5 bytes remain,
  // the C# loop's else branch appends one final token equal to the data
  // length (the end sentinel the record loop pairs against). Both C#
  // passes (count, then fill) are replicated so the token list, including
  // any zero-filled tail, matches exactly.
  function isFrameStart(data, x) {
    return data[x] === PIPE &&
      data[x + 1] !== PIPE &&
      data[x + 2] !== PIPE &&
      data[x + 3] !== PIPE &&
      data[x + 4] === PIPE;
  }

  function tokenizeItems(data) {
    var count = 0;
    for (var x = 0; x < data.length; x++) {
      if (data.length > x + 4) {
        if (isFrameStart(data, x)) { count++; x += 4; }
      } else {
        count++; x += 4;
      }
    }
    var tokens = new Array(count);
    for (var i = 0; i < count; i++) tokens[i] = 0;
    for (var y = 0, tok = 0; y < data.length; y++) {
      if (data.length > y + 4) {
        if (isFrameStart(data, y)) { tokens[tok] = y; tok++; y += 4; }
      } else {
        tokens[tok] = data.length; tok++; y += 4;
      }
    }
    return tokens;
  }

  // ItemsClass.parse_item: returns [sid, qty, cdn].
  function parseItemRecord(rec) {
    // SID: Conv.ToInt32(BytePeice(sitem, 1, 3), true). The true flag is
    // XLib's big-endian flag, and on a 3-byte piece the verified Conv
    // semantics give b[0]<<16 | b[1]<<8 | b[2].
    var sidPiece = bytePeice(rec, 1, 3);
    var sid = (sidPiece[0] << 16) | (sidPiece[1] << 8) | sidPiece[2];

    // Quantity: little-endian int32 at record bytes 5..8, but only if none
    // of those bytes is 0x7C; if any is, qty is the sentinel -1 (the C#
    // UI disables the Qty box for such items).
    var chk = true;
    for (var x = 5; x < 9; x++) {
      if (rec[x] === PIPE) chk = false;
      if (!chk) break;
    }
    var qty = chk ? convInt32LE(bytePeice(rec, 5, 4)) : -1;

    // Condition: only searched when the record is longer than 15 bytes.
    // Scan from byte 10 for the pair 7C 25 ("|%") with at least 5 bytes
    // from the marker to the record end (sitem.Length >= x + 5); the
    // float is the 4 bytes at marker + 3, read little-endian and
    // truncated to int by the C# (int) cast. No marker: cdn is -1.
    var cdn = -1;
    if (rec.length > 15) {
      for (var y = 10; y < rec.length - 1; y++) {
        if (rec[y] === PIPE && rec[y + 1] === PERCENT && rec.length >= y + 5) {
          cdn = Math.trunc(convSingleLE(bytePeice(rec, y + 3, 4)));
          break;
        }
      }
    }
    return [sid, qty, cdn];
  }

  // parseInventory(save) -> [{ index, offset, sid, fid, qty, condition }]
  // `condition` is the C# SGItems.cdn value (integer percent, or -1 when
  // the record carries no condition); it is also attached as `cdn` for
  // callers that prefer the C# name. `offset` is the absolute file offset
  // of the record (inventory_fitem + token offset), as in the C# grid.
  function parseInventory(save) {
    if (!save || !save.bytes || !save.formid || !save.formid.table || !save.inventory) {
      throw new Error('FNVInventory.parseInventory: save is missing bytes, formid.table or inventory anchors');
    }
    var bytes = save.bytes;
    var table = save.formid.table;
    var inv = save.inventory;
    var firstItem = (inv.firstItem != null) ? inv.firstItem : inv.start;
    var endItem = (inv.endItem != null) ? inv.endItem : inv.end;
    // Savegame.break_down: player_inventory = bytes[fitem .. eitem).
    var itemdata = bytes.subarray(firstItem, endItem);

    var tokens = tokenizeItems(itemdata);
    var items = [];
    // ItemsClass.process_inventory: records are the token pairs
    // [tokens[x], tokens[x+1]); records of length <= 9 are skipped, and a
    // record is kept only when sid != 0 and sid < lookup_table.Length.
    for (var x = 0; x < tokens.length - 1; x++) {
      var rec = bytePeice(itemdata, tokens[x], tokens[x + 1] - tokens[x]);
      if (rec.length > 9) {
        var idata = parseItemRecord(rec);
        var sid = idata[0];
        if (sid !== 0 && sid < table.length) {
          items.push({
            index: items.length,
            offset: firstItem + tokens[x],
            sid: sid,
            fid: table[sid],
            qty: idata[1],
            condition: idata[2],
            cdn: idata[2],
            length: tokens[x + 1] - tokens[x],
            endOffset: firstItem + tokens[x + 1]
          });
        }
      }
    }
    return items;
  }

  // ---------------------------------------------------------------------
  // Writes.
  // ---------------------------------------------------------------------

  // Fallout3VE.update_item_qty: savegame_update(item_offset + 0x5,
  // BitConverter.GetBytes(qty)) - a 4-byte little-endian int32 written in
  // place at item.offset + 5. Savegame.savegame_update refuses a write
  // that would not fit entirely in the buffer; this returns whether the
  // write landed (the C# wrapper ignores that result and returns true
  // unconditionally, a quirk not worth reproducing in a UI-facing API).
  function setItemQty(save, item, qty) {
    var bytes = save.bytes;
    var offset = item.offset + 0x5;
    if (!bytes || bytes.length < offset + 4) return false;
    dataViewOf(bytes).setInt32(offset, qty, true);
    item.qty = qty;
    return true;
  }

  // Fallout3VE.update_item_cdn + Savegame.savegame_cdnupdate: scan
  // forward from the item offset over the WHOLE save buffer (not just
  // the record) for the first triple 7C 25 7C ("|%|") and write the
  // 4-byte little-endian float32 at marker + 3. Note the write side
  // requires the trailing 0x7C that the read side does not. The value is
  // written as the float32 of the given value; for the integer values
  // the desktop app passes (its cdn parameter is an int) this is exactly
  // Conv.GetBytes((float)cdn, false). If no marker exists the C# writes
  // nothing and still returns true; this returns whether a write landed,
  // so callers can tell a no-op from an edit.
  function setItemCondition(save, item, value) {
    var bytes = save.bytes;
    if (!bytes) return false;
    for (var x = item.offset; x < bytes.length; x++) {
      if (bytes[x] === PIPE && bytes[x + 1] === PERCENT && bytes[x + 2] === PIPE) {
        if (x + 3 + 4 > bytes.length) return false;
        dataViewOf(bytes).setFloat32(x + 3, value, true);
        item.condition = Math.trunc(value);
        item.cdn = item.condition;
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------
  // Item database: Database.cs.
  // ---------------------------------------------------------------------

  // Group search order, exactly the order load_database_files appends the
  // files to _lookuplist: falloutnv, lonesomeroad, oldworldblues,
  // honesthearts, deadmoney, tribal, classic, caravan, mercenary.
  var GROUP_ORDER = [
    'falloutnv',
    'lonesomeroad',
    'oldworldblues',
    'honesthearts',
    'deadmoney',
    'tribal',
    'classic',
    'caravan',
    'mercenary'
  ];

  // Which load-order plugin name drives the prefix remap for each DLC
  // group (Database.cs: deadm, honesth, oldwb, lroad).
  var DLC_PLUGIN = {
    deadmoney: 'DeadMoney.esm',
    honesthearts: 'HonestHearts.esm',
    oldworldblues: 'OldWorldBlues.esm',
    lonesomeroad: 'LonesomeRoad.esm'
  };

  // DatabaseClass(ord[]) prefix computation: for each DLC plugin present
  // in the load order, the prefix is the string "0" + index of that
  // plugin in the order array. If a plugin appears twice the later index
  // wins, because the C# loop keeps overwriting. If a plugin is absent,
  // its group is loaded unmodified (the C# variable stays null).
  function computePrefixes(loadOrder) {
    var prefixes = {};
    if (Array.isArray(loadOrder)) {
      for (var i = 0; i < loadOrder.length; i++) {
        for (var group in DLC_PLUGIN) {
          if (loadOrder[i] === DLC_PLUGIN[group]) prefixes[group] = '0' + i;
        }
      }
    }
    return prefixes;
  }

  function groupsOf(db) {
    if (!db) return {};
    if (db.groups && typeof db.groups === 'object') return db.groups;
    return db;
  }

  // Build the flat, ordered entry list the C# _lookuplist represents:
  // groups in GROUP_ORDER, each group's keys in their stored order, with
  // the DLC remap applied to the FormID string. The remap is the C#
  // String.Replace("01", prefix): ALL non-overlapping occurrences of
  // "01" in the key are replaced (not just the load-order prefix), and
  // the replacement text is not rescanned. JS replaceAll with a string
  // pattern has exactly those semantics.
  function buildEntries(db, loadOrder) {
    var groups = groupsOf(db);
    var prefixes = computePrefixes(loadOrder);
    var entries = [];
    for (var g = 0; g < GROUP_ORDER.length; g++) {
      var groupName = GROUP_ORDER[g];
      var group = groups[groupName];
      if (!group || typeof group !== 'object') continue;
      var prefix = prefixes[groupName];
      var keys = Object.keys(group);
      for (var k = 0; k < keys.length; k++) {
        var number = keys[k];
        if (prefix != null) number = number.replaceAll('01', prefix);
        var e = group[keys[k]];
        entries.push({ number: number, type: e.type, name: e.name });
      }
    }
    return entries;
  }

  // C# fid.ToString("X8"): 8-digit uppercase hex of the 32-bit value.
  function fidHex(fid) {
    if (typeof fid === 'string') return fid.toUpperCase();
    return (fid >>> 0).toString(16).toUpperCase().padStart(8, '0');
  }

  // First entry whose number CONTAINS the fid hex as a substring: that is
  // literally what DatabaseClass.get_description / get_type test
  // (item.i_number.Contains(f_id.ToString("X8"))), each returning the
  // first match in list order. For well-formed 8-char keys this is the
  // same as equality; the substring form is kept for fidelity (a DLC key
  // remapped by a two-digit load-order index grows past 8 chars and can
  // then contain an 8-char fid). Fallbacks are the C# ones: name
  // "UNKNOWN", type "UK".
  function lookupInEntries(entries, hex) {
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].number.indexOf(hex) !== -1) return entries[i];
    }
    return null;
  }

  // loadItemDb(jsonObject): wrap the grouped itemdb.json object in a db
  // handle. resolveNames and dbLookup accept this handle or the raw
  // grouped object interchangeably.
  function loadItemDb(jsonObject) {
    if (!jsonObject || typeof jsonObject !== 'object') {
      throw new Error('FNVInventory.loadItemDb: expected the parsed itemdb.json object');
    }
    if (jsonObject.groups && typeof jsonObject.groups === 'object') return jsonObject;
    return { groups: jsonObject };
  }

  // dbLookup(db, fid, loadOrder): one FormID to { type, name, number }.
  // `fid` may be a number or an 8-char hex string. `loadOrder` is the
  // save's plugin name array (save.loadOrder); omit it for the
  // no-remap behaviour of the parameterless DatabaseClass constructor.
  // Not found: { type: 'UK', name: 'UNKNOWN', number: null }.
  function dbLookup(db, fid, loadOrder) {
    var entries = buildEntries(db, loadOrder);
    var hit = lookupInEntries(entries, fidHex(fid));
    if (!hit) return { type: 'UK', name: 'UNKNOWN', number: null };
    return { type: hit.type, name: hit.name, number: hit.number };
  }

  // resolveNames(items, save, db): attach name and type to each item in
  // place (plus `description` as an alias of name, matching the C# grid's
  // descrip field, and `fidHex`). Uses save.loadOrder for the DLC prefix
  // remap, as Fallout3VE.load_database does with
  // savegame.savegame_loadorder. Returns the same items array.
  function resolveNames(items, save, db) {
    var entries = buildEntries(db, save ? save.loadOrder : undefined);
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var hex = fidHex(item.fid);
      var hit = lookupInEntries(entries, hex);
      item.name = hit ? hit.name : 'UNKNOWN';
      item.type = hit ? hit.type : 'UK';
      item.description = item.name;
      item.fidHex = hex;
    }
    return items;
  }

  // ---------------------------------------------------------------------
  // True item insertion.
  //
  // Inserting a record grows the file, so the stored values that point
  // past the inventory must move with it. The adjustment set, derived
  // from the game-side structure, is: the File Location Table offsets
  // for formIDArray, history and globalData2 each grow by the record
  // length, and the stored data length of the change form that contains
  // the inventory (the player form) grows by the same amount. No FormID
  // table entry is added: only items already registered in the save are
  // eligible. insertItem verifies the mutated bytes in full before it
  // returns anything, and it never mutates the input save.
  // ---------------------------------------------------------------------

  function getCore() {
    if (global && global.FNVCore) return global.FNVCore;
    if (typeof globalThis !== 'undefined' && globalThis.FNVCore) {
      return globalThis.FNVCore;
    }
    return null;
  }

  function normalizeFid(fid) {
    if (typeof fid === 'number') {
      if (!isFinite(fid)) return null;
      return Math.trunc(fid) >>> 0;
    }
    if (typeof fid === 'string') {
      var s = fid.trim();
      if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s.slice(2), 16) >>> 0;
      if (/^[0-9a-f]{8}$/i.test(s)) return parseInt(s, 16) >>> 0;
      if (/^[0-9a-f]+$/i.test(s) && /[a-f]/i.test(s)) {
        return parseInt(s, 16) >>> 0;
      }
      if (/^[0-9]+$/.test(s)) return parseInt(s, 10) >>> 0;
    }
    return null;
  }

  function readUint32At(bytes, offset) {
    return dataViewOf(bytes).getUint32(offset, true);
  }

  function writeUint32At(bytes, offset, value) {
    dataViewOf(bytes).setUint32(offset, value >>> 0, true);
  }

  function readLengthFieldAt(bytes, offset, size) {
    if (size === 1) return bytes[offset];
    if (size === 2) return dataViewOf(bytes).getUint16(offset, true);
    return dataViewOf(bytes).getUint32(offset, true);
  }

  function writeLengthFieldAt(bytes, offset, size, value) {
    if (size === 1) { bytes[offset] = value & 0xFF; return; }
    if (size === 2) { dataViewOf(bytes).setUint16(offset, value, true); return; }
    dataViewOf(bytes).setUint32(offset, value >>> 0, true);
  }

  function inventoryWithNames(save, db) {
    var items = parseInventory(save);
    if (db) resolveNames(items, save, db);
    return items;
  }

  // The template is an existing simple consumable record the new record
  // can be cloned from: resolved type ALCH, exactly 11 bytes, with a real
  // quantity field and no condition. The LAST such record at or before
  // the insertion point wins.
  function findTemplate(items, insertionPoint) {
    var template = null;
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.type !== 'ALCH') continue;
      if (item.length !== 11) continue;
      if (item.qty === -1) continue;
      if (item.condition !== -1) continue;
      var atOrBefore = (typeof item.endOffset === 'number')
        ? item.endOffset <= insertionPoint
        : item.offset < insertionPoint;
      if (!atOrBefore) continue;
      template = item;
    }
    return template;
  }

  // listInsertableItems(save, db) -> [{ fid, sid, name, type, category }]
  // Only simple consumables (database type exactly ALCH) whose FormID is
  // already registered in this save's FormID table, which are not already
  // in the inventory, and for which a usable template record exists.
  function listInsertableItems(save, db) {
    if (!save || !save.bytes || !save.formid || !save.formid.table || !db) {
      return [];
    }
    var items = inventoryWithNames(save, db);
    var insertionPoint = (save.inventory && save.inventory.endItem != null)
      ? save.inventory.endItem : null;
    if (insertionPoint === null) return [];
    if (!findTemplate(items, insertionPoint)) return [];

    var existing = {};
    for (var i = 0; i < items.length; i++) {
      existing[fidHex(items[i].fid)] = true;
    }
    var table = save.formid.table;
    var entries = buildEntries(db, save.loadOrder);
    var seen = {};
    var out = [];
    for (var e = 0; e < entries.length; e++) {
      var entry = entries[e];
      if (!entry || entry.type !== 'ALCH') continue;
      if (typeof entry.number !== 'string' ||
          !/^[0-9a-f]{8}$/i.test(entry.number)) continue;
      var fid = parseInt(entry.number, 16) >>> 0;
      var hex = fidHex(fid);
      if (seen[hex]) continue;
      var sid = -1;
      for (var s = 1; s < table.length; s++) {
        if (table[s] === fid) { sid = s; break; }
      }
      if (sid <= 0) continue;
      var sidBytes = [(sid >> 16) & 0xFF, (sid >> 8) & 0xFF, sid & 0xFF];
      if (sidBytes[0] === PIPE || sidBytes[1] === PIPE ||
          sidBytes[2] === PIPE) continue;
      if (existing[hex]) continue;
      if (!entry.name || entry.name === 'UNKNOWN') continue;
      seen[hex] = true;
      out.push({
        fid: fid,
        sid: sid,
        name: entry.name,
        type: entry.type,
        category: entry.type
      });
    }
    out.sort(function (a, b) {
      var an = String(a.name).toLowerCase();
      var bn = String(b.name).toLowerCase();
      if (an < bn) return -1;
      if (an > bn) return 1;
      return a.fid - b.fid;
    });
    return out;
  }

  function bytesEqualAt(a, aStart, b, bStart, length) {
    for (var i = 0; i < length; i++) {
      if (a[aStart + i] !== b[bStart + i]) return false;
    }
    return true;
  }

  function valuesEqual(a, b) {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) {
        if (!valuesEqual(a[i], b[i])) return false;
      }
      return true;
    }
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      var ka = Object.keys(a);
      var kb = Object.keys(b);
      if (ka.length !== kb.length) return false;
      for (var k = 0; k < ka.length; k++) {
        if (!valuesEqual(a[ka[k]], b[ka[k]])) return false;
      }
      return true;
    }
    return a === b;
  }

  // insertItem(save, db, fid) -> { bytes, item, recordLength, insertionPoint }
  // Pure with respect to the input save: on any failure it throws and
  // save.bytes is left untouched.
  function insertItem(save, db, fidInput) {
    var Core = getCore();
    if (!Core || typeof Core.parseSave !== 'function' ||
        typeof Core.inspectStructure !== 'function') {
      throw new Error('FNVInventory.insertItem: FNVCore with ' +
        'inspectStructure is not available');
    }
    if (!save || !save.bytes) {
      throw new Error('FNVInventory.insertItem: invalid save object');
    }
    var fid = normalizeFid(fidInput);
    if (fid === null) {
      throw new Error('FNVInventory.insertItem: invalid FormID');
    }

    // Re-parse from the input bytes so eligibility and every offset are
    // recomputed from scratch, and the input save is never mutated.
    var beforeSave = Core.parseSave(save.bytes);
    var before = beforeSave.bytes;

    var eligible = listInsertableItems(beforeSave, db);
    var chosen = null;
    for (var e = 0; e < eligible.length; e++) {
      if (eligible[e].fid === fid) { chosen = eligible[e]; break; }
    }
    if (!chosen) {
      throw new Error('FNVInventory.insertItem: item ' + fidHex(fid) +
        ' is not eligible for insertion (it must be a simple consumable ' +
        'already registered in this save, not already in the inventory, ' +
        'with no 0x7C byte in its SID and a usable template record)');
    }
    var sid = chosen.sid;

    var insertionPoint = beforeSave.inventory.endItem;
    var resolvedItems = inventoryWithNames(beforeSave, db);
    var template = findTemplate(resolvedItems, insertionPoint);
    if (!template) {
      throw new Error('FNVInventory.insertItem: no usable template ' +
        'record (a simple 11 byte ALCH record is required)');
    }
    var N = template.length;
    if (N !== 11) {
      throw new Error('FNVInventory.insertItem: template record length ' +
        'is ' + N + ', expected 11');
    }

    // Clone the template record, then replace the SID and the quantity.
    // Byte 10 (the extra byte) and the frame bytes come from the template.
    var record = new Uint8Array(
      before.subarray(template.offset, template.offset + template.length));
    record[1] = (sid >> 16) & 0xFF;
    record[2] = (sid >> 8) & 0xFF;
    record[3] = sid & 0xFF;
    new DataView(record.buffer, record.byteOffset, record.byteLength)
      .setInt32(5, 1, true);

    if (record.length <= 9) {
      throw new Error('FNVInventory.insertItem: new record is too short');
    }
    if (record[0] !== PIPE || record[4] !== PIPE || record[9] !== PIPE) {
      throw new Error('FNVInventory.insertItem: new record framing is ' +
        'invalid (bytes 0, 4 and 9 must be 0x7C)');
    }
    for (var sb = 1; sb <= 3; sb++) {
      if (record[sb] === PIPE) {
        throw new Error('FNVInventory.insertItem: SID contains a 0x7C byte');
      }
    }
    for (var qb = 5; qb <= 8; qb++) {
      if (record[qb] === PIPE) {
        throw new Error('FNVInventory.insertItem: quantity contains a ' +
          '0x7C byte');
      }
    }

    var st = Core.inspectStructure(beforeSave);
    if (st.walkEnd !== st.flt.globalData2) {
      throw new Error('FNVInventory.insertItem: change form walk does ' +
        'not end at the Global Data Table 2 offset');
    }
    if (!(st.flt.formIDArray > insertionPoint) ||
        !(st.flt.history > insertionPoint) ||
        !(st.flt.globalData2 > insertionPoint)) {
      throw new Error('FNVInventory.insertItem: a File Location Table ' +
        'offset that must move is not after the insertion point');
    }
    var pf = st.playerForm;
    var newLen = pf.dataLength + N;
    var lenLimit = pf.lengthSelector === 0 ? 255
      : pf.lengthSelector === 1 ? 65535 : 0xFFFFFFFF;
    if (newLen > lenLimit) {
      throw new Error('FNVInventory.insertItem: player form length ' +
        newLen + ' does not fit its existing length field width');
    }

    // Splice the record in at the insertion point.
    var mutated = new Uint8Array(before.length + N);
    mutated.set(before.subarray(0, insertionPoint), 0);
    mutated.set(record, insertionPoint);
    mutated.set(before.subarray(insertionPoint), insertionPoint + N);

    // Ledger: the three FLT offsets past the insertion point, and the
    // player form stored length, all at their original file offsets.
    var fltOffset = st.fltOffset;
    writeUint32At(mutated, fltOffset + 0, st.flt.formIDArray + N);
    writeUint32At(mutated, fltOffset + 4, st.flt.history + N);
    writeUint32At(mutated, fltOffset + 16, st.flt.globalData2 + N);
    writeLengthFieldAt(mutated, pf.lengthFieldOffset, pf.lengthFieldSize,
      newLen);

    // Verification gate. Every check must pass or nothing is returned.

    // (a) Length grew by exactly the record length.
    if (mutated.length !== before.length + N) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'mutated length is not the original length plus ' + N);
    }

    // (b) Byte-diff discipline: the suffix is the original suffix shifted
    // by N, and the prefix is unchanged except in the allowed ranges.
    if (!bytesEqualAt(mutated, insertionPoint + N, before, insertionPoint,
        before.length - insertionPoint)) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'bytes after the insertion point changed');
    }
    var allowed = [
      [fltOffset + 0, fltOffset + 4],
      [fltOffset + 4, fltOffset + 8],
      [fltOffset + 16, fltOffset + 20],
      [pf.lengthFieldOffset, pf.lengthFieldOffset + pf.lengthFieldSize]
    ];
    for (var p = 0; p < insertionPoint; p++) {
      if (mutated[p] === before[p]) continue;
      var inAllowed = false;
      for (var a = 0; a < allowed.length; a++) {
        if (p >= allowed[a][0] && p < allowed[a][1]) { inAllowed = true; break; }
      }
      if (!inAllowed) {
        throw new Error('FNVInventory.insertItem: verification failed, ' +
          'unexpected byte change at offset ' + p);
      }
    }

    // (c) Ledger read-back from the mutated bytes.
    var fltBefore = [st.flt.formIDArray, st.flt.history, st.flt.globalData1,
      st.flt.changeForms, st.flt.globalData2, st.flt.globalData1Count,
      st.flt.globalData2Count, st.flt.changeFormCount];
    var fltAfter = [];
    for (var fi = 0; fi < 8; fi++) {
      fltAfter.push(readUint32At(mutated, fltOffset + fi * 4));
    }
    var fltMoved = { 0: true, 1: true, 4: true };
    for (var fj = 0; fj < 8; fj++) {
      var expectedFlt = fltMoved[fj] ? fltBefore[fj] + N : fltBefore[fj];
      if (fltAfter[fj] !== expectedFlt) {
        throw new Error('FNVInventory.insertItem: verification failed, ' +
          'File Location Table value ' + fj + ' is ' + fltAfter[fj] +
          ', expected ' + expectedFlt);
      }
    }
    if (readLengthFieldAt(mutated, pf.lengthFieldOffset,
        pf.lengthFieldSize) !== newLen) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'player form length was not updated');
    }

    // (d) Full structural walk on a fresh parse of the mutated bytes.
    var afterSave = Core.parseSave(mutated);
    var stAfter = Core.inspectStructure(afterSave);
    if (stAfter.walkEnd !== stAfter.flt.globalData2) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'mutated change form walk does not end at the mutated Global ' +
        'Data Table 2 offset');
    }
    var pfAfter = stAfter.forms[pf.index];
    if (!pfAfter || pfAfter.dataLength !== newLen ||
        pfAfter.lengthSelector !== pf.lengthSelector ||
        pfAfter.lengthFieldOffset !== pf.lengthFieldOffset) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'player form length, selector or field offset changed shape');
    }

    // (e) Header, load order, character values and the FormID table are
    // all unchanged.
    if (afterSave.name !== beforeSave.name ||
        afterSave.location !== beforeSave.location ||
        afterSave.karma !== beforeSave.karma ||
        afterSave.time !== beforeSave.time ||
        afterSave.level !== beforeSave.level) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'header fields changed');
    }
    if (!valuesEqual(afterSave.loadOrder, beforeSave.loadOrder) ||
        !valuesEqual(afterSave.special, beforeSave.special) ||
        !valuesEqual(afterSave.skills, beforeSave.skills) ||
        !valuesEqual(afterSave.stats, beforeSave.stats) ||
        afterSave.xp !== beforeSave.xp) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'load order or character values changed');
    }
    if (afterSave.formid.count !== beforeSave.formid.count ||
        afterSave.formid.table.length !== beforeSave.formid.table.length) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'FormID table size changed');
    }
    for (var t = 0; t < beforeSave.formid.table.length; t++) {
      if (afterSave.formid.table[t] !== beforeSave.formid.table[t]) {
        throw new Error('FNVInventory.insertItem: verification failed, ' +
          'FormID table entry ' + t + ' changed');
      }
    }

    // (f) Inventory re-parse: every pre-existing record identical, and
    // the last record is the new item.
    var beforeItems = parseInventory(beforeSave);
    var afterItems = parseInventory(afterSave);
    if (afterItems.length !== beforeItems.length + 1) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'inventory count is ' + afterItems.length + ', expected ' +
        (beforeItems.length + 1));
    }
    for (var bi = 0; bi < beforeItems.length; bi++) {
      var bItem = beforeItems[bi];
      var aItem = afterItems[bi];
      if (!aItem || aItem.fid !== bItem.fid || aItem.sid !== bItem.sid ||
          aItem.qty !== bItem.qty || aItem.condition !== bItem.condition) {
        throw new Error('FNVInventory.insertItem: verification failed, ' +
          'pre-existing inventory record ' + bi + ' changed');
      }
      var expectedOffset = bItem.offset >= insertionPoint
        ? bItem.offset + N : bItem.offset;
      if (aItem.offset !== expectedOffset) {
        throw new Error('FNVInventory.insertItem: verification failed, ' +
          'pre-existing inventory record ' + bi + ' moved unexpectedly');
      }
      if (!bytesEqualAt(afterSave.bytes, aItem.offset, before, bItem.offset,
          bItem.length)) {
        throw new Error('FNVInventory.insertItem: verification failed, ' +
          'pre-existing inventory record ' + bi + ' bytes changed');
      }
    }
    var last = afterItems[afterItems.length - 1];
    if (!last || last.fid !== fid || last.sid !== sid || last.qty !== 1 ||
        last.condition !== -1) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'the last inventory record is not the new item');
    }
    if (!bytesEqualAt(afterSave.bytes, last.offset, record, 0, record.length)) {
      throw new Error('FNVInventory.insertItem: verification failed, ' +
        'the new record bytes do not match the built record');
    }

    return {
      bytes: mutated,
      item: {
        fid: fid,
        sid: sid,
        name: chosen.name,
        type: chosen.type,
        qty: 1,
        condition: -1
      },
      recordLength: N,
      insertionPoint: insertionPoint
    };
  }

  var api = {
    parseInventory: parseInventory,
    setItemQty: setItemQty,
    setItemCondition: setItemCondition,
    resolveNames: resolveNames,
    loadItemDb: loadItemDb,
    dbLookup: dbLookup,
    fidHex: fidHex,
    listInsertableItems: listInsertableItems,
    insertItem: insertItem
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.FNVInventory = api;
})(typeof window !== 'undefined' ? window : globalThis);
