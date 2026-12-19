// AI Mode results are served from /search with `udm=50`, but Google drops that parameter on
// some navigations and keeps only `atvm=2` / `ictx=2` (observed in the wild). Treating only
// `udm=50` as an AI page made the background believe the AI run had failed and fall back to Lens.
function isAiSearchParams(parsed) {
  if (parsed.pathname !== '/search') return false;
  if (parsed.searchParams.get('udm') === '50') return true;
  return parsed.searchParams.has('atvm') || parsed.searchParams.has('ictx');
}

export function isGoogleAiModePage(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'www.google.com') return false;
    if (/^\/(?:sorry|recaptcha)(?:\/|$)/i.test(parsed.pathname)) return false;
    if (parsed.pathname === '/ai' || parsed.pathname === '/aimode') return true;
    return isAiSearchParams(parsed);
  } catch {
    return false;
  }
}

export function googleFollowupMode(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return null;
    if (!['lens.google.com', 'www.google.com'].includes(parsed.hostname)) return null;
    if (/^\/(?:sorry|recaptcha)(?:\/|$)/i.test(parsed.pathname)) return 'manual';
    if (parsed.hostname === 'www.google.com' && parsed.pathname === '/search') return 'search';
    if (parsed.hostname === 'lens.google.com' &&
      (parsed.pathname !== '/' || parsed.searchParams.has('vsrid'))) return 'search';
    return null;
  } catch {
    return null;
  }
}
