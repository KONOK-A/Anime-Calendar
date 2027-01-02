import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { buildArchive } from '../server/archive-builder.js';
import { validateArchive } from '../server/archive.js';

const members: Record<string, object[]> = {
  person: [
    { id: 10, name: '工房', type: 1, infobox: '|简体中文名= 星工房\n|别名={\n[英文名|Star Studio]\n[昵称|星社]\n}' },
    { id: 11, name: '工房' }, { id: 12, name: '声优甲' }, { id: 13, name: '声优乙' },
    { id: 14, name: '仅出资' },
  ],
  'person-characters': [
    { subject_id: 1, character_id: 12, person_id: 12, type: 0 },
    { subject_id: 1, character_id: 12, person_id: 13, type: 3 },
    { subject_id: 2, character_id: 12, person_id: 13, type: 0 },
    { subject_id: 2, character_id: 99, person_id: 12, type: 0 },
  ],
  'subject-persons': [
    { subject_id: 1, person_id: 10, position: 67 }, { subject_id: 1, person_id: 11, position: 67 },
    { subject_id: 1, person_id: 14, position: 42 }, { subject_id: 1, person_id: 13, position: 2 },
    { subject_id: 1, person_id: 13, position: 10 }, { subject_id: 2, person_id: 10, position: 67 },
  ],
  character: [{ id: 12, name: '主人公', infobox: '|简体中文名= 小小' }, { id: 99, name: '小猫' }],
  'subject-characters': [
    { subject_id: 1, character_id: 12, type: 1 }, { subject_id: 2, character_id: 12, type: 2 },
    { subject_id: 1, character_id: 99, type: 2 },
  ],
  'subject-relations': [{ subject_id: 1, related_subject_id: 2, relation_type: 3 }, { subject_id: 1, related_subject_id: 3, relation_type: 1 },
    { subject_id: 1, related_subject_id: 5, relation_type: 6 }, { subject_id: 2, related_subject_id: 4, relation_type: 10 },
    { subject_id: 1, related_subject_id: 4, relation_type: 8 }, { subject_id: 6, related_subject_id: 2, relation_type: 5 }],
  subject: Array.from({ length: 6000 }, (_, i) => ({
    type: 2, platform: 1, nsfw: false, id: i + 1, name: '虚构' + i,
    ...(i === 5 && { platform: 3, meta_tags: ['日本'], date: '2012-07-01', infobox: '|上映年度=2012年7月1日' }),
    ...(!i && { meta_tags: ['日本', '校园'], tags: [{ name: '推理', count: 30 }, { name: '星工房', count: 900 }] }),
  })),
};
// Keep the file boundary: names precede subjects in this simulated ZIP.
vi.mock('yauzl', () => ({
  openPromise: async () => ({
    async *eachEntry() { for (const name of Object.keys(members)) yield { fileName: name + '.jsonlines', uncompressedSize: 1024 }; },
    openReadStreamPromise(entry: { fileName: string }) {
      return Readable.from(members[entry.fileName.split('.')[0]].map(x => JSON.stringify(x) + '\n'));
    },
    close() {},
  }),
}));

describe('Archive discovery', () => {
  it('补录候选和基础源关联不要求都有日本标签，无关的境外电影不进入提取物', async () => {
    const original = members.subject;
    const links = members['subject-relations'];
    try {
      members['subject-relations'] = [...links, { subject_id: 7002, related_subject_id: 7003, relation_type: 5 }];
      members.subject = [...original, ...[7001, 7002, 7003].map(id => ({
        type:2, platform:3, nsfw:false, id, name:'独立影片'+id,
        infobox:'|上映年度=2020年2月2日', date:'2020-02-02', meta_tags:id===7001 ? ['日本'] : [],
      }))];
      const data = await buildArchive('sample', {digest: '1'.repeat(64), publishedAt: '2026-12-15T21:00:00Z', filename: '', url: '', size: 1 },
        new Set([7002]));
      expect(data.rows.filter(r => r.id >= 7001).map(r => r.id)).toEqual([7001,7002]);
      expect(data.rows.find(r=>r.id===7002)?.recut).toBe(true);
      expect(data.discovery?.related.some(([a]) => a === 7002)).toBe(false);
    } finally { members.subject = original; members['subject-relations'] = links; }
  });
  it('按职位、条目和角色建立关联，区分同名主体、不同版本和无配音角色', async () => {
    const steps: string[] = [];
    const data = await buildArchive('sample', { digest: '1'.repeat(64), publishedAt: '2026-12-15T21:00:00Z', filename: '', url: '', size: 1 },
      new Set(), step => steps.push(step));
    expect(steps).toEqual(['subjects', 'discovery']);
    const index = validateArchive(JSON.parse(JSON.stringify(data))).discovery;
    expect(index?.staff).toEqual([[1,10,67], [1,11,67], [1,13,2], [1,13,10], [2,10,67]]);
    expect(index?.people).toHaveLength(4);
    expect(index?.people[0]).toEqual([10, '星工房', '工房', ['Star Studio','星社']]);
    expect(index?.characters[0]).toEqual([12, '小小', '主人公', []]);
    expect(index?.cast).toEqual(expect.arrayContaining([[1,12,12,1,0], [1,12,13,1,3], [2,12,13,2,0], [1,99,0,2,0]]));
    expect(index?.cast).toHaveLength(4);
    expect(index?.tags).toEqual([[1,'校园',null], [1,'推理',30]]);
    expect(data.version).toBe(3);
    expect(index?.related).toEqual([[1,2,3], [1,5,6], [2,4,10], [6,2,5]]);
    expect(data.rows.find(row => row.id === 6)?.include).toBe(false);
    expect(data.rows[0].tags).toContain('星工房');
  });
});

it('社区标签只接受有依据的明确词项，公共标签优先，数据与展示标签分开', async () => {
  const { subjectTags } = await import('../server/discovery-archive.js');
  const votes = ['治愈系', '运动', '体育', '悬疑', '推理系', '京都动画', '2026年10月', '漫改', '伪科学', '校园怪谈'];
  expect(subjectTags(7, { meta_tags: ['运动','奇幻','日本'], tags: [
    ...votes.map(name => ({ name, count: 8 })), { name: '机战', count: 1 },
  ] })).toEqual([[7,'运动',null], [7,'奇幻',null], [7,'治愈',8], [7,'悬疑',8], [7,'推理',8]]);
});

it('公共标签与社区共用同义词，公开题材优先于同名投票', async () => {
  const {subjectTags} = await import('../server/discovery-archive.js');
  expect(subjectTags(8, {meta_tags:['体育','治愈系','推理系'],tags:[{ name:'运动',count:90 }]}))
    .toEqual([[8,'运动',null],[8,'治愈',null],[8,'推理',null]]);
});

it('角色名单尚在、配音关联整类丢失时不能把全体无配音当成新快照', async () => {
  const original = members['person-characters'];
  members['person-characters'] = [];
  try {
    await expect(buildArchive('sample', {digest:'1'.repeat(64),publishedAt:'2026-12-15T21:00:00Z',filename:'',url:'',size:1}))
      .rejects.toThrow(/关联资料/);
  } finally { members['person-characters'] = original; }
});
