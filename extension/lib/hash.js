/* Shared DJB2 helpers. The exact arithmetic must stay identical to v1.3.0
 * (website index.html + sync.js) so existing customers' licences keep working. */

export function djb2(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = (((h << 5) + h) + str.charCodeAt(i)) & 0xffffffff;
  }
  return h;
}

export function djb2Hex(str, len) {
  return Math.abs(djb2(str)).toString(16).toUpperCase().padStart(len, "0").slice(0, len);
}

export function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}
