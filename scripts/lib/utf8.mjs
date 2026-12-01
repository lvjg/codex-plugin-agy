export function truncateUtf8Bytes(text, maxBytes, notice = "") {
  const str = String(text ?? "");
  if (Buffer.byteLength(str, "utf8") <= maxBytes) {
    return { text: str, truncated: false };
  }

  const noticeBytes = Buffer.byteLength(notice, "utf8");
  const budget = Math.max(0, maxBytes - noticeBytes);

  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(str.slice(0, mid), "utf8") <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  // Never split a UTF-16 surrogate pair at the truncation boundary.
  if (lo > 0 && lo < str.length) {
    const prev = str.charCodeAt(lo - 1);
    const next = str.charCodeAt(lo);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      lo -= 1;
    }
  }

  return {
    text: `${str.slice(0, lo)}${notice}`,
    truncated: true
  };
}
