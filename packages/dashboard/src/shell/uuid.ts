/**
 * A v4 UUID for ids made in the page. `crypto.randomUUID` only exists in a
 * secure context (HTTPS or localhost), and the dashboard is also opened over
 * plain HTTP on a LAN address, where calling it throws. `getRandomValues` is
 * there in every context, so the id is built from that when the browser
 * hasn't `randomUUID`.
 */
type Source = Pick<Crypto, "getRandomValues"> &
  Partial<Pick<Crypto, "randomUUID">>;

export const uuid = (source: Source = crypto): string => {
  const own = source.randomUUID?.();

  if (own !== undefined) return own;

  const bytes = source.getRandomValues(new Uint8Array(16));
  const view = new DataView(bytes.buffer);

  // The version nibble is 4, and the variant's top bits are 10
  view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x40);
  view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80);

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));

  return [
    hex.slice(0, 4),
    hex.slice(4, 6),
    hex.slice(6, 8),
    hex.slice(8, 10),
    hex.slice(10),
  ]
    .map((group) => group.join(""))
    .join("-");
};
