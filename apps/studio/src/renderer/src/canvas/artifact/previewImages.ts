export type PreviewImage = { blob: Blob; image: string };

export function previewBlob(source: string | Blob): Blob {
  if (source instanceof Blob) return source;
  const prefix = 'data:image/png;base64,';
  if (!source.startsWith(prefix)) throw new TypeError('Invalid preview image');
  const decoded = atob(source.slice(prefix.length));
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) bytes[index] = decoded.charCodeAt(index);
  return new Blob([bytes], { type: 'image/png' });
}

export const previewImages = {
  create(source: string | Blob): PreviewImage {
    const blob = previewBlob(source);
    return { blob, image: URL.createObjectURL(blob) };
  },
  async decode(source: string): Promise<void> {
    const image = new Image();
    image.src = source;
    await image.decode();
  },
  revoke(image: string): void { URL.revokeObjectURL(image); },
};

export type PreviewImages = typeof previewImages;
