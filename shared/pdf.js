export function isPdfUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    return /\.pdf$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}
