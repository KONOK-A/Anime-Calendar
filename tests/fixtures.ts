export const rawCatalog = {
  siteMeta: {
    bangumi: { title: 'Bangumi', type: 'info', urlTemplate: 'https://bgm.tv/subject/{{id}}' },
    bilibili: { title: '哔哩哔哩', type: 'onair', urlTemplate: 'https://www.bilibili.com/bangumi/media/md{{id}}', regions: ['CN'] },
    resource: { title: '资源站', type: 'resource', urlTemplate: 'https://example.com/{{id}}' },
  },
  items: [{
    title: 'テストの旅', titleTranslate: { 'zh-Hans': ['星旅', '星之旅'], en: ['A journey'] },
    type: 'tv', lang: 'ja', officialSite: 'https://example.com/anime',
    begin: '2026-10-19T15:30:00Z', broadcast: 'R/2026-10-19T15:30:00Z/P7D', end: '',
    sites: [{ site: 'bangumi', id: '1' }, { site: 'bilibili', id: '10', url: 'https://www.bilibili.com/bangumi/play/ss10', regions: ['TW'], begin: '2026-10-19T15:30:00Z', broadcast: 'R/2026-10-19T15:30:00Z/P7D' }, { site: 'resource', id: '1' }],
  }, {
    title: '帰り道', titleTranslate: {}, type: 'web', lang: 'ja', officialSite: '',
    begin: '2026-10-30T10:00:00Z', broadcast: 'R/2026-10-30T10:00:00Z/P0D', end: '',
    sites: [{ site: 'bangumi', id: '2' }],
  }],
};

export const rawCalendar = [{ weekday: { id: 1, cn: '星期一' }, items: [{ id: 1, type: 2 }] }];

// The listing, disc and eventual network premiere refer to the same film.
export const film = {
  title: 'テストの旅', titleTranslate: { 'zh-Hans': ['星旅 剧场版'] },
  type: 'movie', lang: 'ja', officialSite: 'https://example.org/movie',
  begin: '2026-03-31', end: '', broadcast: 'R/2026-03-31T00:00:00Z/P7D',
  sites: [{ site: 'bangumi', id: '31' }, {
    site: 'bilibili', id: '31', begin: '2026-09-06T15:30:00Z', broadcast: 'R/2026-09-06T15:30:00Z/P7D',
  }],
};

export const releaseCases = [
  { id: 'bgm:31', type: 'movie', title: '星旅 剧场版', episodes: 3 },
  { id: 'bgm:32', type: 'ova', title: '夜行列车', episodes: 2 },
  { id: 'bgm:33', type: 'ova', edition: 'oad', title: '星旅 随书动画', episodes: 1 },
  { id: 'bgm:34', type: 'tv', edition: 'special', title: '星旅 特别篇', episodes: 2 },
  { id: 'bgm:35', type: 'ova', title: '回程', episodes: null },
] as const;
