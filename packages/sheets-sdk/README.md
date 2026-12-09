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
| The sheet (kind 33460) | A small root listing the chunks and their keys, NIP-44 encrypted with the sheet's **view key**, signed by its own **edit key** |
| Library entry (kind 33462) | The sheet's keys and title, NIP-44 encrypted to the owner |
| Grant (kind 33461) | The keys (edit key for editors only), NIP-44 encrypted to one recipient |

Relays never see cell contents, titles or who a sheet is shared with in plaintext. A save uploads only
the chunks that changed. Formulas are recalculated on every write with the same engine the app uses,
because the app shows stored values.

`src/format/` and `src/formula/` are copies of the app's storage and formula code (the same convention
as kanban-sdk's crypto copies); `test/fixtures/app-sheet.json` is a sheet written by the app itself and
guards the format.

## Limits

- Writes replace the sheet: two writers saving the same version keep the later save.
- Reading refuses sheets over ~1M cells / 12 MB compressed (the app's editor limit); pass `{ limits: false }` to `open` to override.
- Sheets still in the pre-v2 FortuneSheet format throw `UnsupportedSheetFormatError`; opening them once in the app upgrades them.
