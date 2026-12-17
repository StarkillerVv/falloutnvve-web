# FalloutNV VE - Web Raw Save Editor

A client-side web page that edits raw Fallout: New Vegas `savegame.dat` files. It is made for FNV-NX Switch saves, and it runs entirely in your browser: your file is never uploaded anywhere.

## Warning

This tool is experimental. Back up your original save before editing, and keep that backup until you have confirmed the edited save loads and plays correctly in game. Edited saves can fail to load or behave unexpectedly.

## How to use it

1. Open `index.html` in a browser. You can open the local file directly, or use a hosted copy of this folder (for example on GitHub Pages).
2. Get your save off the Switch SD card. For FNV-NX the save lives at:

   `switch/fnv-nx/renut/<id>/425307E0/00000001/save.dat`

   Copy that `save.dat` somewhere you can reach it from the browser. Keep an untouched backup copy of it first.
3. Drop the file onto the page, or click the drop zone and browse for it.
4. Check the character summary at the top (name, location, level, play time, karma). If those look right, the save was read correctly.
5. Edit what you want:
   - S.P.E.C.I.A.L. (Strength, Perception, Endurance, Charisma, Intelligence, Agility, Luck)
   - Skills (Barter, Energy Weapons, Explosives, Guns, Lockpick, Medicine, Melee Weapons, Repair, Science, Sneak, Speech, Survival, Unarmed)
   - Stats: XP, Carry Weight, Health (HP), Action Points (AP), Damage Resistance, Radiation Resistance, Karma, Critical Chance, Speed, Reload Speed, Throwing, Player Size, Dehydration (H2O), Sleep Deprivation, Damage Threshold (DT)
   - Inventory: item quantities and conditions. Rows you change are highlighted.
   - Inventory, experimental item insertion: at the end of the item list, pick an item from the drop down menu and click Add. Only eligible items are listed (see the Notes below). A new item is inserted at the end of the inventory with quantity 1, and you can raise its quantity with the quantity box afterwards.
6. Click "Download edited save". The edited file downloads under the same filename as the file you dropped in.
7. Copy the downloaded file back to the same folder on the SD card, replacing the original `save.dat` (your backup is your way back if anything goes wrong), then launch the game and load the save.

Notes:

- The page only accepts raw saves. A raw save starts with `FO3SAVEGAME`.
- If you drop an Xbox 360 container (STFS, starting with `CON `, `LIVE` or `PIRS`) the page will say so and will not edit it. Extract the raw `savegame.dat` from the container first, for example with Horizon, then drop the extracted file.
- Item names come from `itemdb.json`, which the page loads only after a save is loaded. If that file cannot be loaded, the stats editor still works in full, and inventory items are shown by FormID so quantities and conditions can still be edited.
- Item insertion is experimental. It only offers simple consumables that are already registered in the save being edited and that are not already in the inventory, because this first version does not add new entries to the save's FormID table. Before the page offers an inserted result, the edited bytes pass a full structural verification: the stored offsets and lengths that point past the inventory are checked, the change form structure is walked end to end, and the inventory is re-parsed to confirm every existing item is unchanged and the new item is present. Even so, back up your original save first and keep that backup until the edited save has loaded and played correctly in game.

## What is included

- `index.html` - the page itself (plain HTML, CSS and vanilla JavaScript, no frameworks and no external resources).
- `fnv-core.js` - the save parser and writer: file detection, header, S.P.E.C.I.A.L., skills, stats and XP.
- `fnv-inventory.js` - the inventory parser, plus quantity and condition editing and the experimental item insertion described above.
- `fnv-core.js` also carries the structural inspection used by insertion: it reads the save's File Location Table and walks every change form by its stored length.
- `itemdb.json` - item names and types used to label inventory rows.
- `LICENSE` - the license for this tool.
- `.nojekyll` - an empty marker file so GitHub Pages serves the files as-is.

## How it was ported

This is a faithful port of the C# parser from the FalloutNV VE fork, not a new format written from scratch. Just like the original, it finds every field offset by scanning the save for the same anchor patterns (the header fields, the FalloutNV.esm load-order anchor, and the stat block anchor), then reads and writes fixed-width values in place at those offsets. Saving writes the whole edited buffer back at the same length, with no padding and no header or trailer changes, exactly like the original raw mode. The one deliberate difference from the desktop editor is the target: the original was built around Xbox 360 STFS containers, while this port works on the raw `savegame.dat` only, which is the form FNV-NX uses.

## Credits

- Original tool: FalloutNV VE by Joseph Newing (synmuffin), from the jnewing FalloutNV VE repository.
- Web port: from the StarkillerVv fork of FalloutNV VE (the fork that added raw save support).

This is a fan tool. It is not affiliated with Bethesda or Obsidian.

## License

BSD-style license, non-commercial use only. See the `LICENSE` file in this folder for the full text. In short: redistribution and use in source and binary forms are permitted with the copyright notice retained, the author's name may not be used to endorse derived products without prior written permission, advertising materials must carry the acknowledgement in the license, and no software using anything found in here may generate profit in any way, shape or form. The software is provided as is, without warranty of any kind.
