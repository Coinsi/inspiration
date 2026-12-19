// Derive the palette from the actual still in the editor. Keep the whole
// operation on the client, including for a user's replacement or local video.
type Color = { r: number; g: number; b: number; n: number };

function distance(a: Color, b: Color) {
  return 2 * (a.r - b.r) ** 2 + 3 * (a.g - b.g) ** 2 + (a.b - b.b) ** 2;
}

function luma(c: Color) {
  return .2126 * c.r + .7152 * c.g + .0722 * c.b;
}

export function stillPalette(pixels: Uint8ClampedArray) {
  const bins = new Map<number, Color>();
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 160) continue;
    const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
    const key = ((r >> 4) << 8) + ((g >> 4) << 4) + (b >> 4);
    const bin = bins.get(key) ?? { r: 0, g: 0, b: 0, n: 0 };
    bin.r += r; bin.g += g; bin.b += b; bin.n++;
    bins.set(key, bin);
  }
  const colors = [...bins.values()].map(({ r, g, b, n }) => ({ r: r / n, g: g / n, b: b / n, n }));
  const centers: Color[] = [];
  // Prefer the dominant tone first. Seed separated highlights next so a
  // small lantern in a blue night shot is not buried in five shades of blue.
  while (centers.length < 5) {
    let candidate: Color | undefined;
    let best = 0;
    for (const c of colors) {
      let nearest = Infinity;
      for (const center of centers) nearest = Math.min(nearest, distance(c, center));
      if (nearest < 30 ** 2) continue;
      const score = centers.length ? nearest * Math.sqrt(c.n) : c.n;
      if (score > best) { candidate = c; best = score; }
    }
    if (!candidate) break;
    centers.push({ ...candidate });
  }
  for (let pass = 0; pass < 5 && centers.length > 0; pass++) {
    const sums = centers.map(() => ({ r: 0, g: 0, b: 0, n: 0 }));
    for (const c of colors) {
      let best = 0;
      for (let i = 1; i < centers.length; i++) {
        if (distance(c, centers[i]) < distance(c, centers[best])) best = i;
      }
      const sum = sums[best];
      sum.r += c.r * c.n; sum.g += c.g * c.n; sum.b += c.b * c.n; sum.n += c.n;
    }
    sums.forEach(({ r, g, b, n }, i) => {
      if (n) centers[i] = { r: r / n, g: g / n, b: b / n, n };
    });
  }
  return centers.sort((a, b) => luma(a) - luma(b)).map(c => "#" +
    [c.r, c.g, c.b].map(value => Math.round(value).toString(16).padStart(2, "0")).join("").toUpperCase());
}

export function sampleStill(image: HTMLImageElement) {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 48;
    const ctx = canvas.getContext("2d");
    if (!ctx) return [];
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return stillPalette(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
  } catch {
    // A cross-origin or unavailable preview can still be viewed and printed.
    return [];
  }
}
