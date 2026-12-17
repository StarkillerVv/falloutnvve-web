#!/usr/bin/env node
/*
 * build-itemdb.js - generate itemdb.json for the FalloutNV VE web port.
 *
 * Source data: the 9 tab-separated .db files the desktop app loads from
 * itemdb\ next to its executable (see Database.cs, load_database_files).
 * Each line is headerless TSV with columns:
 *   [0] FormID, 8-char uppercase hex     (lookup key, LTIndex.i_number)
 *   [1] editor ID                        (ignored by Database.cs)
 *   [2] record type, e.g. WEAP           (LTIndex.i_type)
 *   [3] a single space                   (ignored by Database.cs)
 *   [4] display name                     (LTIndex.i_description)
 *
 * The .db files are NOT clean UTF-8 (falloutnv.db has raw non-UTF-8 bytes);
 * the desktop app reads them with the system default encoding, so this
 * script decodes them as windows-1252, matching that behaviour.
 *
 * Output shape (grouping preserved because Database.cs keeps one list built
 * file by file and the DLC load-order prefix remap depends on which plugin
 * file a FormID came from; fnv-inventory.js applies the remap at lookup
 * time, so the keys stored here are the raw keys from the .db files):
 *
 *   { "falloutnv": { "001234AB": { "type": "WEAP", "name": "..." }, ... },
 *     "deadmoney": { ... }, ... }
 *
 * Usage:
 *   node tools/build-itemdb.js [inputDir] [outputPath]
 * Defaults: inputDir  = ../../../falloutnvve-raw/Fallout3VE/bin/Debug/itemdb
 *           outputPath = ../itemdb.json (next to fnv-inventory.js)
 */
'use strict';

const fs = require('fs');
const path = require('path');

// File base names, in the order Database.cs appends them to its lookup list
// in load_database_files(): base game first, then the DLC files in the
// order lonesomeroad, oldworldblues, honesthearts, deadmoney, then the four
// pre-order packs. fnv-inventory.js searches the groups in this same order.
const FILES = [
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

function main() {
  const inputDir = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.resolve(__dirname, '..', '..', 'falloutnvve-raw', 'Fallout3VE', 'bin', 'Debug', 'itemdb');
  const outputPath = process.argv[3]
    ? path.resolve(process.argv[3])
    : path.resolve(__dirname, '..', 'itemdb.json');

  const decoder = new TextDecoder('windows-1252');
  const db = {};
  let total = 0;

  for (const base of FILES) {
    const file = path.join(inputDir, base + '.db');
    const text = decoder.decode(fs.readFileSync(file));
    const group = {};
    let count = 0;
    // Split on \n only (the files are LF-terminated; lonesomeroad.db has no
    // trailing newline, so its last record still counts). A trailing empty
    // segment after the final newline is skipped, as are blank lines.
    for (let line of text.split('\n')) {
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') continue;
      const cols = line.split('\t');
      if (cols.length < 5) {
        console.error('warning: ' + base + '.db line with ' + cols.length + ' columns skipped: ' + JSON.stringify(line));
        continue;
      }
      const key = cols[0];
      if (Object.prototype.hasOwnProperty.call(group, key)) {
        // Database.cs keeps duplicates in its list and the first one wins on
        // lookup; keep the first here too and say so.
        console.error('warning: duplicate FormID ' + key + ' in ' + base + '.db, keeping the first entry');
        continue;
      }
      group[key] = { type: cols[2], name: cols[4] };
      count++;
    }
    db[base] = group;
    total += count;
    console.log(base + '.db: ' + count + ' entries');
  }

  const json = JSON.stringify(db);
  fs.writeFileSync(outputPath, json + '\n');
  const bytes = fs.statSync(outputPath).size;
  console.log('wrote ' + outputPath + ': ' + total + ' entries, ' + bytes + ' bytes');
}

main();
