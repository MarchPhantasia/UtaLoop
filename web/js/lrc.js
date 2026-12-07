/** Decode LRC timestamps in milliseconds, including repeated timestamps and offsets. */
export function parseLrc(text = '') {
  const rows = [];
  const offset = Number(text.match(/\[offset:([+-]?\d+)\]/i)?.[1] || 0);
  for (const line of text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    const tags = [...line.matchAll(/\[(\d+):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    const last = tags.at(-1);
    if (!last) continue;
    const value = line.slice(last.index + last[0].length).trim();
    for (const [, min, sec, frac = ''] of tags) {
      const start = Math.max(0, (+min * 60 + +sec) * 1000 + Number(frac.padEnd(3, '0')) - offset);
      if (Number.isFinite(start)) rows.push({ start, text: value });
    }
  }
  return rows.sort((a, b) => a.start - b.start);
}
