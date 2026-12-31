/** A PNG's size in pixels, read from the start of its data URL, so the page keeps the picture's place before it loads. */
export function pngSize(image: string): { width?: number; height?: number } {
  const base64 = /^data:image\/png;base64,([A-Za-z0-9+/]{32})/.exec(image)?.[1];
  if (!base64) return {};
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}
