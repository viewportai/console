/** Standard base64 with padding (Standard Webhooks secrets are `whsec_<base64>`). */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
