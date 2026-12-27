// Fictional roles shared by API and browser checks. No additions to the public catalog.
export function discoveryFixture() {
  return {
    version: 1, publishedAt: '2026-10-27T20:00:00.000Z', digest: '7'.repeat(64),
    rows: [{ id: 1, name: 'テストの旅', cn: '', aliases: [], type: 'tv', date: '2026-10-01', end: '', episodes: null,
      include: false, rating: null, tags: [], summary: '' }],
    discovery: {
      version: 1,
      people: [[12, '制作公司丙', '海の工房', ['蓝工房']], [13, '星星社', '星星社', []],
        [10, '导演甲', '監督甲', []], [14, '导演甲', '別人', []], [200, '声优0', '声优零', ['セイユウ']],
        [201, '声优1', '声优壹', []]],
      characters: [[100, '主角甲', '原名0', []], [101, '配角1', '原名1', []]],
      staff: [[1,12,67], [2,12,67], [2,13,67], [3,13,67], [1,10,2], [2,10,6], [3,14,2]],
      cast: [[1,100,200,1,0], [1,101,201,2,0], [1,101,200,2,3], [2,100,201,1,0], [3,100,200,2,0]],
      tags: [[1,'校园',null],[1,'推理',25],[1,'日常',null],[2,'校园',null],[2,'音乐',10],[3,'推理',12]],
      related: [[1,2,3],[2,1,2],[2,3,3]],
    },
  };
}
