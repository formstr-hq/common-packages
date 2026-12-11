# @formstr/sheets-sdk

Headless TypeScript SDK for [Formstr Sheets](https://sheets.formstr.app): private, end-to-end encrypted
spreadsheets on Nostr and Blossom. Byte-compatible with the app — a sheet made here opens there, and
the other way round.

```ts
import { SheetsSDK } from "@formstr/sheets-sdk";

const sheets = new SheetsSDK({ signer }); // any NIP-07/46-style signer with nip44Encrypt/Decrypt

const entry = await sheets.create({
  title: "Budget",
  tabs: [{ name: "Costs", rows: [["Item", "Cost"], ["Rent", 1200], ["Food", 300], ["Total", "=SUM(B2:B3)"]] }],
});

await sheets.appendRows(entry.coordinate, [["Travel", 450]], { tab: "Costs" });
await sheets.setCells(entry.coordinate, { B4: "=SUM(B2:B3,B5)" });

const { values, display } = await sheets.read(entry.coordinate, { range: "A1:B5" });
// display[3] → ["Total", "1950"]

await sheets.share(entry.coordinate, bobPubkey, "editor"); // shows up in Bob's library
const link = await sheets.link(entry.coordinate, "view");   // https://sheets.formstr.app/s/naddr1…#nkeys=…
```

Without a signer, `open`/`read` and (with an edit link) the write methods work on share links.

## How a sheet is stored

| What | Where |
| --- | --- |
| Cells and layout | FSB2 frames (deflate-raw JSON), cut into row chunks, AES-GCM encrypted (NIP-FS, via `@formstr/drive-sdk`) on the user's Blossom servers |
| A writer's version (kind 33460) | A small root listing the chunks and their keys, NIP-44 encrypted with the sheet's **view key**. The owner signs theirs with the sheet's **anchor key**; every other writer with a per-sheet author key their account vouches for |
| Roster (kind 33463) | Who may write (invited editors, and whether edit links may), signed by the anchor key, encrypted with the view key |
| Invitation (kind 1059, NIP-59 gift wrap) | The view keys, sealed to one person |
| Library entry (kind 33462) | The sheet's keys and title, NIP-44 encrypted to the owner |

Every sheet made here or in the app is collaborative: each writer keeps their own version, and opening a
sheet merges them all, cell by cell (the newest edit of a cell wins; a cleared cell stays cleared; rows
others inserted or deleted keep their place). A save publishes only this writer's version, so two people
saving at once both keep their edits. The anchor key never leaves the owner: removing someone moves the
sheet to new keys, so they can read nothing written after. Older single-writer sheets (signed with an edit
key, shared by grants of kind 33461) still open and save as before.

Relays never see cell contents, titles or who a sheet is shared with in plaintext. A save uploads only
the chunks that changed. Formulas are recalculated on every write with the same engine the app uses,
because the app shows stored values.

`src/format/`, `src/formula/` and `src/collab/` are copies of the app's storage, formula and
collaboration code (the same convention as kanban-sdk's crypto copies); the app's `docs/collaboration.md`
is the protocol. `test/fixtures/app-sheet.json` is a sheet written by the app itself and guards the format.

## Limits

- On older single-writer sheets a save replaces the sheet: two writers saving the same version keep the later save.
- An edit link used without an account writes under an author key that lasts as long as the `SheetsSDK` instance.
- Reading refuses sheets over ~1M cells / 12 MB compressed (the app's editor limit); pass `{ limits: false }` to `open` to override.
- Sheets still in the pre-v2 FortuneSheet format throw `UnsupportedSheetFormatError`; opening them once in the app upgrades them.
