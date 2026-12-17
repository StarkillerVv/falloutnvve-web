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
            cdn: idata[2]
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

  var api = {
    parseInventory: parseInventory,
    setItemQty: setItemQty,
    setItemCondition: setItemCondition,
    resolveNames: resolveNames,
    loadItemDb: loadItemDb,
    dbLookup: dbLookup,
    fidHex: fidHex
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.FNVInventory = api;
})(typeof window !== 'undefined' ? window : globalThis);
