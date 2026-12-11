/** A random lowercase id (chunk ids, sheet ids), as the app makes them. */
export function randomId(length = 12): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}
