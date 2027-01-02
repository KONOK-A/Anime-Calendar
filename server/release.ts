export function calendarDay(d: unknown): d is string {
  return typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
}

export function eligibleTitle(title: string) {
  return !/(?:\b(?:PV|MV|CM|TVCM|WebCM|2DMV|3DMV)\b|(?:記念|公式|特別|新作|コラボ)(?:PV|MV|CM)|プロモーション(?:ビデオ|映像)|トレーラー|ミュージックビデオ|music video|総集編|再放送|傑作選|ベストセレクション|リマスター|ダイジェスト|振り返り|特別編集版|特番|コマーシャル|(?:広告|告知)映像)/iu.test(title.normalize('NFKC'));
}

export function isReleaseType(type: unknown): type is 'movie' | 'ova' {
  return type === 'movie' || type === 'ova';
}

export function releaseTitle(title: string) {
  return eligibleTitle(title) && !/総集篇|总集[篇编]|總集[篇編]|再編集|特別編集|再放送|リマスター|剪辑版|重映|精选集|宣传片|予告編|広告映像|セレクション|総集|再编辑/.test(title);
}

// A subject's generic date can refer to a festival, a later TV showing or
// a disc reissue. Prefer the field for the original medium, in Japan.
export function releaseInfo(box: string, type: 'ova' | 'movie') {
  const fields = type === 'movie'
    ? /^(?:上映年度|上映日期?|公开日|公開日|劇場公開日|首映日|其他上映年度)$/
    : /^(?:发售日期?|发行日期?|発売日|首发日)$/;
  const japanese = new Set<string>(), unmarked = new Set<string>();
  for (const [, key, value] of box.matchAll(/^\|[ \t]*([^\s=|]+)[ \t]*=[ \t]*(\{[^{}]*\}|[^\r\n|{}]*)/gm)) {
    if (!fields.test(key!)) continue;
    const text = value!.normalize('NFKC');
    const parts = text.startsWith('{')
      ? Array.from(text.matchAll(/\[([^\]|\r\n]+)\|([^\]|\r\n]+)\]/g), m => m[2] + '(' + m[1] + ')')
      : text.split(/[、,;]|\/(?=\s*\d{4})|(?<=\))(?=\d{4})/);
    for (const part of parts) {
      const date = /^(\d{4})[年./-](\d{1,2})[月./-](\d{1,2})日?\s*(?:\(([^)]+)\))?$/.exec(part.trim());
      if (!date) continue;
      const day = date[1] + '-' + date[2]!.padStart(2, '0') + '-' + date[3]!.padStart(2, '0');
      if (!calendarDay(day)) continue;
      const region = date[4]?.trim();
      if (region && /^日本(?:上映|首映|公開|公映)?$/.test(region)) japanese.add(day);
      else if (key !== '其他上映年度' && (!region || type === 'ova' && /^(?:第?\d+[巻卷]|BD|DVD)$/.test(region))) unmarked.add(day);
    }
  }
  const days = japanese.size ? japanese : unmarked;
  const day = days.size === 1 ? [...days][0]! : '';
  return { day, japanesePremiere: type === 'movie' && !!day && japanese.size === 1 };
}

export function bundledWithBook(description: string, title: string) {
  const named = /\bOAD\b/i.test(title.normalize('NFKC'));
  return description.normalize('NFKC').split(/[。！？\n;；]/u).some(sentence => {
    const book = /单行本|単行本|コミック|漫画|漫畫|小说|小説|雑誌|杂志/.test(sentence);
    const bundle = /同捆|同梱|付属|付録|附赠|捆绑|附带|附帶|付き|附OAD|赠送|(?:OAD|DVD)付|付原创DVD|アニメDVDが付いた/.test(sentence);
    if (book && bundle && /单行本|単行本|[巻卷号]/.test(sentence)
        && /\b(?:OAD|OVA|DVD|BD|Blu-ray)\b/i.test(sentence)) return true;
    // The bilingual title can supply the OAD label, but never the book evidence.
    if (!named || !/\d+[巻卷]/.test(sentence) || /游戏|遊戲|ゲーム/.test(sentence)) return false;
    return bundle || book && /随.+限定版发售|限定版收录|特別装版に収録|OAD动画限定版|DVD附/.test(sentence);
  });
}

export function movieDuration(value: string) {
  const m = /^(约|約)?\s*([1-9]\d{0,2})\s*(?:分钟|分|分間|min)$/i.exec(value);
  return m ? (m[1] ? '约 ' : '') + m[2] + ' 分钟' : undefined;
}
