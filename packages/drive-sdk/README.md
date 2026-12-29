# @formstr/drive-sdk

Headless TypeScript SDK for the Formstr Drive protocol (NIP-FS): encrypted file metadata on Nostr,
encrypted single blobs on Blossom, and ephemeral-key file sharing — byte-compatible with
[formstr-drive](https://github.com/formstr-hq/formstr-drive) at
[`0064bff`](docs/protocol.md#11-provenance-verification-and-keeping-in-sync).

Self-contained: it runs on plain Node (>= 20) and in browsers with nothing but `nostr-tools` underneath — no
Web Worker, no IndexedDB, no `@formstr/local-relay`. No UI and no key storage either: you bring an identity
signer, and relays and Blossom servers are plain URLs.

```sh
pnpm add @formstr/drive-sdk
```

| | |
|---|---|
| [`docs/protocol.md`](docs/protocol.md) | the one protocol reference: wire format, scope, deliberate differences from the app, verification |

## What you inject

You hand the SDK three things:

| Name | What it is |
|---|---|
| `store` | how the SDK reads and publishes Nostr events — a `FileEventStore` (below). `createRelayPoolStore` is the built-in one |
| `signer` | the user's **identity** signer: `getPublicKey`, `signEvent`, `nip44Encrypt`, `nip44Decrypt` (a NIP-07 / NIP-46 / `@formstr/signer` signer, wrapped to this shape) |
| `transport` | how the SDK talks to Blossom servers; `createFetchBlossomTransport()` is the default |

```ts
import { createFetchBlossomTransport, createRelayPoolStore, type IdentitySigner } from "@formstr/drive-sdk";

const store = createRelayPoolStore({ relays: ["wss://relay.damus.io", "wss://nos.lol"] });
const signer: IdentitySigner = /* your identity signer */;
const transport = createFetchBlossomTransport();
```

That is the whole setup; nothing else is required. `createRelayPoolStore` is plain websockets over
`nostr-tools`' `SimplePool`: reads and publishes go to your `relays` (a per-call `relays` hint is added, never
substituted), publishes report each relay's answer, and a small in-memory cache serves `localOnly` reads and
makes a write visible to the next read.

**On Node 20** there is no global `WebSocket`, so pass one: `createRelayPoolStore({ relays, webSocket: WebSocket })`
with the [`ws`](https://www.npmjs.com/package/ws) package (Node 22+ and browsers need nothing). Note that
`nostr-tools` keeps that choice process-wide.

**`FileEventStore`** is just three methods, so you can swap it for your own: `observe(filters, handlers,
{ localOnly?, relays? })`, `publishEvent(event, { relays? })`, and optionally `seenOn(id)` and a `relays` list.
That is what lets a host that already owns a relay layer plug it in — for example an app running
[`@formstr/local-relay`](../local-relay) can pass its `dataLayer` (or wrap it with `localRelayStore` from
`@formstr/drive-sdk/local-relay`, which imports nothing from local-relay). The SDK does not depend on it.

**Other names in the examples below.** `keyring` is the Drive Key keyring, taken from a `ready`
`resolveDriveKeyStatus` result (`status.keyring`); `relays` is a list of `wss://` URLs (extra read hints for one
call); `entry` / `entries` are `FileEntry` values from `fetchFiles`.

**Who signs what.** Metadata, shares and share bookkeeping are encrypted and signed with the **Drive
Key** — no signer prompt. The **identity** signer is used only for the Drive Key event itself and for
Blossom authorization (upload / get / delete).

## Drive Key

The Drive Key is a secp256k1 secret in the user's own replaceable event at `d=0:<pubkey>`. It is a
**keyring**: an active key plus every previous key, so files written before a rotation stay readable.

```ts
import { resolveDriveKeyStatus, mintDriveKey, rotateDriveKey } from "@formstr/drive-sdk";

const status = await resolveDriveKeyStatus({ store, signer });
switch (status.kind) {
  case "ready":           // status.keyring.active / .previous
  case "empty-confirmed": // proven: no key exists. The only status that permits mintDriveKey.
  case "unresolved":      // status.reason — timeout, unreachable relays, unreadable event…
}
```

`unresolved` is **never** "empty". A timeout, an unreachable relay, an event this build cannot read, or a
store that cannot prove relay coverage all resolve to `unresolved`, and nothing in the package creates a
key on that verdict.

> **The mint hazard.** There is one Drive Key event per identity and it is replaceable: publishing a second
> does not sit beside the first, it replaces it on every relay that accepts it, orphaning every file under
> the original key. Do not write `current ?? await mintDriveKey(…)` — a missing answer is not evidence that
> no key exists. `mintDriveKey` re-resolves uncached and throws `DriveKeyMintRefusedError` unless the
> verdict is `empty-confirmed`. See [the protocol doc, §2.3](docs/protocol.md#23-the-mint-hazard-and-the-rules-that-contain-it).

- `mintDriveKey(ctx)` — first key only; optional durable `marker` refuses a second mint for an identity.
- `rotateDriveKey(ctx, { encryptionKey? })` — needs a `ready` keyring; the old active key moves into
  `previousKeys`. Nothing can publish a keyring that drops a key.
- `healDriveKey(ctx)` — republishes the union when a relay's newest event is narrower than the keys you hold.
- `createDriveKeyStatusCache(ctx)` — `ready` cached, `empty-confirmed` for 30 s, `unresolved` never.

`empty-confirmed` needs two things: a store with `seenOn`, and the list of relays that must all have answered
(`configuredRelays`). The built-in `createRelayPoolStore` provides both — its own `relays` list is used when you
don't pass `configuredRelays`. With a custom store that has neither, it is never emitted and the host decides
what a first-time user is.

## List, upload, download

```ts
import { fetchFiles, uploadFile, downloadFile } from "@formstr/drive-sdk";

const handle = fetchFiles({ store, keyring, onFiles: render, onEose });   // FileEntry[]
handle.stop();

const uploaded = await uploadFile(file, {
  name: file.name, type: file.type || "application/octet-stream", parent: "", folder: "/work", // the app lists by `folder`
  servers: ["https://blossom.example", "https://backup.example"],
}, { store, keyring, signer, transport, onProgress });

uploaded.upload.landed;     // servers that took the blob → also what `servers` in the metadata says
uploaded.upload.failures;   // every server that did not, and why (refused vs failed)

const blob = await downloadFile(entry, { transport, signer });
```

`fetchFiles` reads the spec shape **and** the app's shape (see [protocol §3](docs/protocol.md#3-file-metadata--typesmetadatats-servicesfileindexts) and [§10](docs/protocol.md#10-where-the-sdk-deliberately-differs-from-the-app)):
`folder` surfaces as `folderPath` (a path, not a parent id), `server` becomes `servers`, `deleted` is a
tombstone and is hidden. Legacy per-chunk files list but `downloadFile` throws `LegacyChunkedFileError`.

Upload: with `transport.canAccept` the SDK runs a BUD-06 preflight — **only 403/413/415 are refusals**;
404/501/429/5xx and timeouts proceed to the real PUT. `strategy: "fallback"` (default) stops at the first
server that accepts; `"replicate"` uploads to all. At least one must succeed.

### Streaming and ranges

```ts
import { downloadFileStream, readFileRange, streamDecrypt, decryptRange } from "@formstr/drive-sdk";

for await (const segment of downloadFileStream(entry, { transport, signer })) sink.write(segment);
const bytes = await readFileRange(entry, 1_000_000, 1_500_000, { transport, signer });
```

`streamDecrypt(reader, file)` (bring your own reader — e.g. a service worker's) throws on truncation
(`BlobTruncatedError`) **and** on trailing bytes (`BlobOverrunError`), and verifies `unencryptedFileHash`
incrementally — anything yielded before an `IntegrityError` is unverified, so discard it. `decryptRange`
fetches only the covering segments and throws `RangeNotSatisfiedError` if the server ignored `Range`
(200, not 206); misaligned bytes are never decoded. The pure `encryptSegment` / `decryptSegment` /
`segmentCount` are exported for hosts that stream.

## Rename, move, delete, dedup

```ts
import { renameFile, moveFile, moveFileToPath, deleteFile, findDuplicate, isBlobLive, linkDuplicate,
         findHashesStillReferenced, renameFolder, moveFolder } from "@formstr/drive-sdk";

await renameFile(entry, "new name", { store, keyring });   // same d, newer created_at, active key
await moveFile(entry, folderId, { store, keyring });        // refuses app-shaped files (no parent id to give)
await moveFileToPath(entry, "/work", { store, keyring });   // by folder path, as the app places files; any file

const dup = findDuplicate(entries, unencryptedFileHash);
if (dup && await isBlobLive(dup, transport)) await linkDuplicate(dup, { name, parent }, { store, keyring });
else await uploadFile(/* … */);

await deleteFile(entry, { store, keyring, signer, transport }, {
  stillReferenced: findHashesStillReferenced(entries, [entry]),
});
```

`deleteFile` tombstones first (and stops if that fails), sends a best-effort NIP-09 request, then deletes
blobs — skipping every hash in `stillReferenced`.

> **Only call `deleteFile` after a full sync.** The SDK cannot tell whether your list is complete, and an
> incomplete one reads exactly like "nothing else uses this blob": the shared blob is destroyed and the
> surviving copies list normally, then 404 at download. The app gates on the index reaching **EOSE** — not
> on "the store is non-empty", because a partially loaded store looks complete to this check. Do the same.

## Sharing

```ts
import { ensureFileShare, resolveShare, revokeShare, listShares } from "@formstr/drive-sdk";

const { url } = await ensureFileShare(entry, { store, keyring, baseUrl: "https://drive.example/" });
// → https://drive.example/#shared=<naddr>&k=<64 hex>

const resolved = await resolveShare(url, { store });            // no signer, no identity
//   { kind: "file", file } | { kind: "revoked", target, at }

const [mine] = await listShares({ store, keyring });            // the app's "Shared by me"
await revokeShare(mine, { store, keyring });
```

`ensureFileShare` is idempotent: a live share for the same file id returns its link instead of
publishing a duplicate, and concurrent calls share one in-flight request. Relay hints in the link come from
the publish result (accepted relays only). Resolving a folder share (`t=container`) throws
`FolderShareUnsupportedError`. SDK shares appear in the app's "Shared by me" because the same
`shared-container` bookkeeping event is written.

## Folders

```ts
import { createFolderMetadata, fetchFolders } from "@formstr/drive-sdk";

const { event } = createFolderMetadata({ name: "Documents", parent: "", keyring });
await store.publishEvent(event);
fetchFolders({ store, keyring, onFolders });  // each folder has its d tag as `id`, plus createdAt
```

Folders use spec `parent` ids (the app has no folder events yet).

## Timestamps

Every addressable publish goes through `nextCreatedAt()`: strictly increasing within a burst, clamped to
`now + 60 s`. Past 61 stamps in one second it holds at the clamp rather than running ahead of the clock.

## Try it against real relays

`scripts/smoke.mjs` runs the whole product once against **live** relays and a **live** Blossom server, using the
built package: drive key (mint only if absence is proven), upload, list, buffered / streamed / ranged download,
rename, share, resolve from a fresh store, revoke, delete. Every cross-network check re-reads through a fresh
connection, so a pass means the relays and servers really hold the data, not that a local cache does.

```sh
pnpm build
pnpm smoke --yes
DRIVE_SMOKE_RELAYS=wss://a.example,wss://b.example DRIVE_SMOKE_BLOSSOM=https://blossom.example pnpm smoke --yes
```

It publishes a few small **encrypted** events and uploads one ~6 KB **encrypted** blob under a brand-new throwaway
key, then deletes the blob and tombstones the file. It prints the servers first and refuses to run without `--yes`.
Things that depend on the server (Range support, honoring DELETE, whether every relay answers) are reported as
warnings, not failures. The same flow runs against in-memory fakes in `test/smoke.test.ts`.

## Upgrading from 0.1

Breaking. `fetchEncryptionKey` / `updateEncryptionKey` are gone (see the hazard above); contexts take
`store` and `keyring` instead of `dataLayer` and `metadataConversationKey`; the store contract is
`publishEvent(event)`, not `publish(template)`; `shareFile` / `createSharedFileMetadata` are replaced by
the sharing API; `uploadFile` defaults to fallback rather than uploading to every server; tag order is now
`d, t, client, encrypted`.

## Reference

`createFileMetadata`, `decryptFileMetadata` (strict) and `decryptFileEntry` / `readFileMetadata` (lenient),
`fileSchema` / `isFile` / `assertFile`, `buildEvent`, `encodeShareLink` / `decodeShareLink`,
`createFetchBlossomTransport`, `createBlossomAuthorization`, `publishDeletionRequest`.
