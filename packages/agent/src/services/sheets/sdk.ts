import { signerManager, nostrRuntime, relayManager, type NostrSigner } from "@formstr/core";
import { SheetsSDK, type SheetsSigner } from "@formstr/sheets-sdk";

/**
 * `NostrSigner` declares the NIP-44 methods optional; sheets need them (library entries and grants
 * are NIP-44 encrypted to their owner). Mirrors `toKanbanSigner`.
 */
export function toSheetsSigner(signer: NostrSigner): SheetsSigner {
  if (!signer.nip44Encrypt || !signer.nip44Decrypt) {
    throw new Error("The active signer does not declare NIP-44 support, which sheets require.");
  }
  const { nip44Encrypt, nip44Decrypt } = signer;
  return {
    getPublicKey: () => signer.getPublicKey(),
    signEvent: (event) => signer.signEvent(event),
    nip44Encrypt: (pubkey, plaintext) => nip44Encrypt.call(signer, pubkey, plaintext),
    nip44Decrypt: (pubkey, ciphertext) => nip44Decrypt.call(signer, pubkey, ciphertext),
  };
}

/** Core's sheets relay set, kept a superset of what sheets.formstr.app reads. */
export function sheetsRelays(): string[] {
  return relayManager.getRelaysForModule("sheets");
}

/**
 * One `SheetsSDK` per (signer instance, pubkey, relay set), for the same reasons as `getKanbanSdk`:
 * the SDK holds a signer instance, so an account switch needs a new one. The instance also remembers
 * which chunks are already on Blossom, so successive edits upload only what changed.
 */
let cached: { signer: NostrSigner; pubkey: string; relayKey: string; sdk: SheetsSDK } | null = null;

export async function getSheetsSdk(): Promise<SheetsSDK> {
  const signer = await signerManager.getSigner();
  const pubkey = await signer.getPublicKey();
  const relays = sheetsRelays();
  const relayKey = relays.join(",");
  if (cached && cached.signer === signer && cached.pubkey === pubkey && cached.relayKey === relayKey) return cached.sdk;
  const sdk = new SheetsSDK({ signer: toSheetsSigner(signer), runtime: nostrRuntime, relays });
  cached = { signer, pubkey, relayKey, sdk };
  return sdk;
}

/** Drops the cached instance. Call on logout, and from tests. */
export function resetSheetsSdk(): void {
  cached = null;
}
