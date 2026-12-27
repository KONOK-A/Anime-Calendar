export function splitSynopsis(summary: string) {
  const text = summary.replace(/\r\n?/g, '\n').trim();
  const marker = /^[\t ]*(?:\[|【)?(?:简介原文|原文简介|日文原文|原文)(?:\]|】)?[：:]?[\t ]*$/m.exec(text);
  const translated = marker ? text.slice(0, marker.index).trim() : text;
  const original = marker ? text.slice(marker.index + marker[0].length).trim() : '';
  const credit = /\n[ \t]*简介来源于?[：:][ \t]*(https?:\/\/\S+)$/i.exec(translated);
  if (credit) {
    try {
      const url = new URL(credit[1]);
      if (!url.username && !url.password) {
        return { summary: translated.slice(0, credit.index).trimEnd(), original, source: { href: url.href, host: url.host } };
      }
    } catch { /* 保留无法识别的来源原文。 */ }
  }
  return { summary: translated, original };
}
